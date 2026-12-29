// Run only on an ephemeral GitHub-hosted Windows VM with a new user profile.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { defaults, saveSettings, loadSettings } from '../../browser/settings.mjs';
import { makeTab, loadState, saveState } from '../../browser/shell/state.ts';

assert.equal(process.env.GITHUB_ACTIONS,'true');
assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');
assert.equal(process.env.GITHUB_REPOSITORY,'ForceMind/Claude-Studio');
assert.equal(process.platform,'win32');
assert.match(process.env.ImageOS ?? '',/^win/i);
assert.ok(process.env.ImageVersion);
const kind=process.argv[2],setup=kind==='setup';
assert.ok(setup||kind==='portable');
const shortTemp = !setup && process.argv[3] === '--short-temp';
const execute=promisify(execFile);
async function runIsolated(command, args) {
  const proc = spawn(command, args, { stdio: 'inherit', windowsHide: true });
  const [exit] = await once(proc, 'exit');
  assert.equal(exit, 0, 'short-path fixture failed');
}
const loopback='127.0.0.1', origin='http://isolated-upgrade.test';
const hash=f=>createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const json=f=>JSON.parse(fs.readFileSync(f,'utf8'));
// NSIS and the pinned installer require canonical fixed-drive paths.
const temp=fs.mkdtempSync(path.join(fs.realpathSync.native(path.join(process.env.LOCALAPPDATA,'Temp')),'live-'));
const unpack=path.join(temp,shortTemp?'Portable unpack directory':'unpack');
fs.mkdirSync(unpack);
process.env.TEMP=process.env.TMP=unpack;
const name=setup?'ClaudeBrowser-Setup.exe':'ClaudeBrowser.exe', pkg=path.join(temp,name);
const appDir=setup?path.join(temp,'Installed'):temp, image=path.join(appDir,'ClaudeBrowser.exe');
const local=path.join(process.env.APPDATA,'Claude Browser');
assert(!fs.existsSync(local),'refuse existing profile');
const data=setup?local:path.join(temp,'.browser-local');
const spec=JSON.parse(fs.readFileSync(new URL('./versions.json',import.meta.url),'utf8'));
const {from,to,sequence}=spec;
const {source:oldHash,target:targetHash,size:expectedSize}=spec[kind];
for(const version of [from,to])assert.match(version,/^\d+\.\d+\.\d+$/);
for(const digest of [oldHash,targetHash])assert.match(digest,/^[a-f0-9]{64}$/);
const checkVersion=(proc,version)=>assert.ok(proc && [version,version+'.0'].includes(proc.version),'process version must be '+version);
const id='win32-x64-stable'+(setup?'-setup':'');
const checkFile=path.join(data,'update-state',id+'.json');
const staging=path.join(data,'update-staging',id);
const jobs=path.join(data,setup?'update-install-setup':'update-install');
const powershell=async code=>{const {stdout,stderr}=await execute('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from("$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'\n"+code,'utf16le').toString('base64')],{windowsHide:true,timeout:30000});if(stderr)console.log(stderr.slice(-900));return stdout.trim()};
const identify=async()=>JSON.parse(await powershell(`
$apps=@(Get-CimInstance Win32_Process -Filter "Name='ClaudeBrowser.exe'" | Where-Object {$_.CommandLine -notmatch '--type=|--lang=' -and (Test-Path -LiteralPath (Join-Path (Split-Path $_.ExecutablePath) 'resources\\app.asar'))})
$p=@($apps|ForEach-Object {Get-Process -Id $_.ProcessId} |Where-Object {$_.MainWindowHandle -ne 0})
if($p.Count -ne 1){ [Console]::Error.WriteLine('main handles: '+$p.Count+' unpacked apps: '+$apps.Count) }
if($p.Count -ne 1){'null'}else{[pscustomobject]@{pid=$p[0].Id;version=$p[0].MainModule.FileVersionInfo.FileVersion}|ConvertTo-Json -Compress}
`));
const noApp=async()=>await powershell("if(Get-Process -Name ClaudeBrowser -ErrorAction SilentlyContinue){'busy'}else{'clear'}")==='clear';
async function waitFor(label, read, timeout = 25000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + label);
}

// Only the local packaged shell is instrumented. Account processes do not inherit command-line flags.
async function shellClient(port, child) {
  const page = await waitFor('packaged shell', async () => {
    assert.equal(child.exitCode, null, 'launcher exited before shell opened');
    const response = await fetch('http://' + loopback + ':' + port + '/json/list',
      { signal: AbortSignal.timeout(1200) }).catch(() => null);
    if (!response?.ok) return;
    return (await response.json()).find(p => p.type === 'page' && p.url.startsWith('file:///') &&
      p.url.endsWith('/resources/app.asar/dist-app/index.html'));
  }, 60000);
  const shortName = /(?:~|%7e)\d/i.test(page.url);
  console.log('Packaged shell path uses short Windows name:', shortName);
  if (shortTemp) assert(shortName, 'NSIS must actually unpack under an 8.3 alias');
  const endpoint = new URL(page.webSocketDebuggerUrl);
  assert.equal(endpoint.host, loopback + ':' + port);
  const ws = new WebSocket(endpoint);
  await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
  let id = 0;
  function rpc(method, params) {
    const request = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error(method + ' timed out')), 20000);
      function finish(error, result) {
        clearTimeout(timer);
        ws.removeEventListener('message', receive);
        if (error) reject(error);
        else resolve(result);
      }
      function receive(event) {
        const message = JSON.parse(event.data);
        if (message.id !== request) return;
        finish(message.error && new Error(message.error.message), message.result);
      }
      ws.addEventListener('message', receive);
      ws.send(JSON.stringify({ id: request, method, params }));
    });
  }
  async function evaluate(expression) {
    const value = await rpc('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    assert.ok(!value.exceptionDetails, value.exceptionDetails?.exception?.description);
    return value.result.value;
  }
  await waitFor('shell bridge', () => evaluate('!!window.claudeBrowser && !!document.querySelector(".chrome")'));
  return {
    read: () => evaluate('window.claudeBrowser.read()'),
    send: async command => assert.equal(await evaluate('window.claudeBrowser.send(' + JSON.stringify(command) + ')'), undefined),
    close: () => ws.send(JSON.stringify({ id: ++id, method: 'Page.close' })),
    disconnect: () => ws.close()
  };
}

async function updateMenu(shell,pid,install){
 const label=install?'退出并安装':'下载';
 const keys='36,40,40,40,40,39,35,'+(install?'38,':'')+'13';
 await shell.send({type:'menu',menu:'app',x:40,y:50});
 await delay(480);
 const result=await powershell(`
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class ConfirmUpdate {
  public delegate bool Visitor(IntPtr window, IntPtr arg);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visitor visit, IntPtr arg);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr window, Visitor visit, IntPtr arg);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int size);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr window, uint msg, IntPtr size, StringBuilder text);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint kind);
  public static void Key(IntPtr h, int key) {
    int scan = ((int)MapVirtualKey((uint)key,0) << 16) | 1;
    PostMessage(h,0x0100,(IntPtr)key,(IntPtr)scan);
    System.Threading.Thread.Sleep(40);
    PostMessage(h,0x0101,(IntPtr)key,(IntPtr)(scan | unchecked((int)0xc0000000)));
  }
  static string ClassName(IntPtr window) {
    var name = new StringBuilder(128);
    GetClassName(window, name, name.Capacity);
    return name.ToString();
  }
  public static bool Confirm(int[] processes) {
    bool clicked = false;
    EnumWindows((dialog, arg) => {
      uint pid;
      GetWindowThreadProcessId(dialog, out pid);
      if (Array.IndexOf(processes, (int)pid) < 0 || ClassName(dialog) != "#32770") return true;
      EnumChildWindows(dialog, (button, ignored) => {
        if (ClassName(button) != "Button") return true;
        var name = new StringBuilder(128);
        SendMessage(button, 0x000D, (IntPtr)name.Capacity, name); // WM_GETTEXT
        if (name.ToString() == "${label}")
          clicked = PostMessage(button, 0x00F5, IntPtr.Zero, IntPtr.Zero); // BM_CLICK
        return !clicked;
      }, IntPtr.Zero);
      return !clicked;
    }, IntPtr.Zero);
    return clicked;
  }
}
'@
$p=Get-Process -Id ${pid}
if($p.ProcessName -ne 'ClaudeBrowser'){throw 'Unexpected app'}
[Console]::OutputEncoding=[Text.Encoding]::UTF8
function Show-Menus {
  $f=[System.Windows.Automation.AutomationElement]::RootElement
  $c=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty,[int]$p.Id)
  $nodes=$f.FindAll([System.Windows.Automation.TreeScope]::Children,$c)
  foreach($w in $nodes){
    $v=$w.Current
    $desc=$v.ClassName+' '+$v.Name
    if($v.NativeWindowHandle -ne $p.MainWindowHandle.ToInt32()){
      $children=$w.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
      $desc+=' '+(($children|ForEach-Object {$_.Current.Name}|Select-Object -First 20) -join '|')
    }
    [Console]::Error.WriteLine($desc.Substring(0,[Math]::Min(125,$desc.Length)))
  }
}
Show-Menus
foreach($key in @(${keys})){
  [ConfirmUpdate]::Key($p.MainWindowHandle,$key)
  Start-Sleep -Milliseconds 240
  if($key -eq 39){Show-Menus}
}
for($i=0;$i -lt 100;$i++){
  if([ConfirmUpdate]::Confirm(@(${pid}))){'confirmed';exit 0}
  Start-Sleep -Milliseconds 100
}
Show-Menus
'Confirmation not found';exit 0
`);
 assert.equal(result,'confirmed',label+' '+result);console.log('native confirmation:',label);
}
async function launch(){
 const probe=net.createServer().listen(0,loopback);await once(probe,'listening');
 const port=probe.address().port;await new Promise(resolve=>probe.close(resolve));
 const child=spawn(image,['--force-renderer-accessibility','--remote-debugging-address='+loopback,'--remote-debugging-port='+port],{stdio:'ignore'});
 return {child,shell:await shellClient(port,child)};
}
const allowed=new Set(['raw.githubusercontent.com','github.com','release-assets.githubusercontent.com']);
const tunnels=[],events=[],bad=[];
let phase='old';
const cookies={A:randomUUID(),B:randomUUID()};
const proxy=http.createServer((q,r)=>{
 const target=URL.parse(q.url);
 if(target?.origin!==origin||!/^\/[AB]$/.test(target.pathname)){r.writeHead(403).end();return}
 const key=target.pathname[1], token='drill='+cookies[key];
 const ok=phase==='old'&&!events.some(e=>e.key===key)&&!q.headers.cookie;
 if(ok)r.setHeader('Set-Cookie',token+'; Path=/; HttpOnly; Max-Age=3600; SameSite=Lax');
 else if(q.headers.cookie!==token)bad.push({phase,key});
 events.push({phase,key});
 console.log('synthetic page',phase,key,ok?'issued':q.headers.cookie===token?'restored':'MISMATCH');
 r.writeHead(200,{'Content-Type':'text/html','Cache-Control':'no-store'}).end('<title>signed-'+key+'</title>synthetic');
});
proxy.on('connect',(q,s,head)=>{
 const [host,port]=q.url.split(':');if(!allowed.has(host)||port!=='443')return s.destroy();
 console.log('CONNECT',host);tunnels.push(host);
 const sock=net.connect(443,host,()=>{s.write('HTTP/1.1 200 OK\r\n\r\n');if(head.length)sock.write(head);s.pipe(sock).pipe(s)});
 sock.on('error',()=>s.destroy());s.on('error',()=>sock.destroy());s.on('close',()=>sock.destroy());
});
const has=(p,k)=>events.some(e=>e.phase===p&&e.key===k);
async function run(){
 assert(await noApp());
 assert.equal(await powershell("Test-Path 'HKCU:\\Software\\00fd1675-490e-51ee-9bc3-830a0cb76a96'"),'False');
 if (shortTemp) {
   console.log('SHORT_TEMP: building disposable starting package with current helper, version label',from);
   await runIsolated('pwsh.exe', ['-NoProfile', '-NonInteractive', '-File',
     'tools/windows-upgrade/short-temp-fixture.ps1', '-Root', temp, '-From', from]);
   const alias = await powershell('(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:TEMP).ShortPath');
   assert.match(alias, /~\d/);
   assert.equal(fs.realpathSync.native(alias).toLowerCase(), unpack.toLowerCase());
   process.env.TEMP=process.env.TMP=alias;
   assert.notEqual(hash(pkg), oldHash, 'must exercise the patched fixture');
 } else {
   await execute('curl.exe',['-q','--proto','=https','-fsSL','--max-redirs','1','--retry','2','--max-time','230','-o',pkg,'https://github.com/ForceMind/Claude-Studio/releases/download/v'+from+'/'+name],{timeout:480000});
   assert.equal(hash(pkg),oldHash);console.log(kind,'official',from,'SHA-256 PASS');
 }
 fs.mkdirSync(data);
 if(setup){
  fs.writeFileSync(path.join(data,'data-location.json'),JSON.stringify({version:1,kind:'local'}));
  await execute(pkg,['/S','/currentuser','/D='+appDir],{timeout:120000,windowsHide:true});
 }
 const oldImage=hash(image);
 console.log('unpack directory canonical',fs.realpathSync.native(unpack)===unpack);
 proxy.listen(0,loopback);await once(proxy,'listening');
 const settings=structuredClone(defaults);settings.port=proxy.address().port;settings.profiles.B.language='de-DE';
 await saveSettings(data,settings);
 const original=await loadSettings(data),state=loadState(data);
 for(const key of ['A','B']){
   const tab=makeTab(origin+'/'+key);
   state.workspaces[key]={tabs:[makeTab(origin+'/saved-'+key),tab],active:tab.id,closed:[]};
 }
 saveState(data,state);
 function checkState(){
   assert.deepEqual(loadState(data).workspaces,state.workspaces);
   assert.deepEqual(bad,[]);
 }
 async function visit(shell,key){
  await shell.send({type:'account',id:key});
  await waitFor('account '+key,async()=>{
   const s=await shell.read();
   assert.deepEqual(s.tabs.map(t=>t.id),state.workspaces[s.account].tabs.map(t=>t.id));
   return s.account===key&&s.active===state.workspaces[key].active&&s.tabs.find(t=>t.id===s.active)?.title==='signed-'+key&&has(phase,key);
  });
  assert.deepEqual(bad,[]);
 }
 const {shell,child}=await launch();
 const old=await waitFor('old shell process',identify);checkVersion(old,from);console.log('old process',old.pid,old.version);
 await visit(shell,'A');await visit(shell,'B');await visit(shell,'A');
 await waitFor('automatic production check',()=>fs.existsSync(checkFile),60000);
 const feed=json(checkFile);assert.equal(feed.sequence,sequence);assert.equal(feed.version,to);
 assert(tunnels.includes('raw.githubusercontent.com'));console.log('startup verified sequence',sequence,to);
 await delay(900);
 await updateMenu(shell,old.pid,false);
 const staged=await waitFor('production package',()=>{
   if(!fs.existsSync(staging))return;
   for(const entry of fs.readdirSync(staging)){
     const file=path.join(staging,entry,'ClaudeBrowser-'+to+'.exe');
     if(fs.existsSync(file)&&fs.statSync(file).size===expectedSize)return file;
   }
 },190000);
 await delay(3000);assert.equal(hash(staged),targetHash);
 for(const host of allowed)assert(tunnels.includes(host));
 console.log('downloaded from production GitHub, SHA-256 PASS',targetHash);
 phase='auto';
 await updateMenu(shell,old.pid,true);
 shell.disconnect();
 await waitFor('old process exit',()=>{
   if(child.exitCode!==null)return true;
   if(fs.existsSync(jobs))for(const key of fs.readdirSync(jobs)){
     const f=path.join(jobs,key,'result.json');
     if(fs.existsSync(f))assert.equal(json(f).code,'INSTALLED','handoff: '+json(f).code);
   }
 },100000);
 const job=await waitFor('installer receipt',()=>{
  if(!fs.existsSync(jobs))return;
  for(const key of fs.readdirSync(jobs)){const f=path.join(jobs,key,'result.json');if(fs.existsSync(f))return f}
 },160000);
 const receipt=json(job);console.log('receipt',receipt.code,receipt.currentVersion,receipt.candidateVersion);
 assert.equal(receipt.code,'INSTALLED');assert.equal(receipt.currentVersion,from);assert.equal(receipt.candidateVersion,to);
 assert.notEqual(hash(image),oldImage);
 if(!setup){assert.equal(hash(image),targetHash);assert.equal(hash(path.join(path.dirname(job),'previous.exe')),oldImage)}
 await waitFor('unassisted restart with A login',()=>has('auto','A'),90000);
 const restarted=await waitFor('restarted process',identify);assert.notEqual(restarted.pid,old.pid);checkVersion(restarted,to);
 checkState();assert.deepEqual(await loadSettings(data),original);
 console.log('automatic restart',old.pid,restarted.pid,restarted.version);
 // The helper relaunches without debugging flags. Use the visible account controls.
 await powershell(`
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
[Console]::OutputEncoding=[Text.Encoding]::UTF8
$p=Get-Process -Id ${restarted.pid}
if($p.ProcessName -ne 'ClaudeBrowser'){throw 'Unexpected app'}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AccountClick {
  [StructLayout(LayoutKind.Sequential)] struct Point { public int x, y; }
  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr hwnd, ref Point pt);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public static void Press(IntPtr hwnd, int x, int y) {
    var pt = new Point {x=x,y=y};
    if (!ScreenToClient(hwnd,ref pt) || pt.x < 0 || pt.y < 0) throw new Exception("Invalid button rectangle");
    IntPtr pos = new IntPtr((pt.y<<16) | pt.x);
    PostMessage(hwnd,0x0200,IntPtr.Zero,pos);
    System.Threading.Thread.Sleep(60);
    PostMessage(hwnd,0x0201,new IntPtr(1),pos);
    System.Threading.Thread.Sleep(80);
    PostMessage(hwnd,0x0202,IntPtr.Zero,pos);
  }
}
'@
[void][AccountClick]::SetProcessDPIAware()
$root=[System.Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle)
$condition=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Button)
function Select-AccountButton([string]$pattern){
  for($n=0;$n -lt 16;$n++){
    $buttons=$root.FindAll([System.Windows.Automation.TreeScope]::Descendants,$condition)
    $match=@($buttons|Where-Object {$_.Current.Name -match $pattern -and $_.Current.IsEnabled -and !$_.Current.IsOffscreen})
    if($match.Count -eq 1){
      $button=$match[0]
      $box=$button.Current.BoundingRectangle
      if($box.IsEmpty){throw 'Account control has no visible rectangle'}
      [AccountClick]::Press($p.MainWindowHandle,[int]($box.Left+$box.Width/2),[int]($box.Top+$box.Height/2))
      return
    }
    Start-Sleep -Milliseconds 350
  }
  throw ('Account control unavailable: '+(($buttons|ForEach-Object {$_.Current.Name}) -join '|'))
}
Select-AccountButton '^账户环境'
Start-Sleep -Milliseconds 600
Select-AccountButton '账户 B\\s*$'
`);
 await waitFor('B login after automatic restart',()=>has('auto','B'),15000);
 assert.deepEqual(bad,[]);
 await powershell("if(!(Get-Process -Id "+restarted.pid+").CloseMainWindow()){throw 'close failed'}");
 console.log('clean close requested after A/B restore');
 await waitFor('clean close',noApp,50000);
 phase='manual';
 const last=await launch();
 await visit(last.shell,'A');await visit(last.shell,'B');
 const current=await waitFor('second launch',identify);assert.notEqual(current.pid,restarted.pid);checkVersion(current,to);
 last.shell.close();await waitFor('last exit',()=>last.child.exitCode!==null,40000);
 checkState();assert.deepEqual(await loadSettings(data),original);
 assert.equal(json(checkFile).sequence,sequence);
 console.log(shortTemp?'PORTABLE_SHORT fixture':kind,from,'->',to,'PASS: automatic restart, second launch, A/B distinct persistent synthetic logins, settings, 4 tabs, order and selections');
 // Keep the released-package control intact. A released updater cannot acquire a
 // fix from its target before the current installation has completed.
 if (!setup && !shortTemp) {
   await waitFor('portable processes closed',noApp,30000);
   proxy.close();
   await runIsolated(process.execPath,[process.argv[1],'portable','--short-temp']);
 }
}
run().then(()=>process.exit(0),e=>{console.error((e.stderr||e.message).replaceAll(/<[^>]+>/g,'').slice(0,700),e.stack?.split('\n').find(line=>line.includes('live-upgrade')));process.exit(1)});
