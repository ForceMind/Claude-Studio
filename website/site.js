"use strict";

const menu = document.querySelector("#menu");
const navigation = document.querySelector("#navigation");
const narrow = window.matchMedia("(max-width: 700px)");

function showMenu(open) {
  menu.hidden = !narrow.matches;
  navigation.hidden = narrow.matches && !open;
  menu.setAttribute("aria-expanded", String(narrow.matches && open));
  menu.textContent = open ? "收起" : "菜单";
}

showMenu(false);
narrow.addEventListener("change", () => showMenu(false));
menu.addEventListener("click", () => showMenu(navigation.hidden));
navigation.addEventListener("click", event => {
  if (narrow.matches && event.target.closest("a[href^='#']")) showMenu(false);
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && narrow.matches && !navigation.hidden) {
    showMenu(false);
    menu.focus();
  }
});

const checksum = document.querySelector("#checksum");
const copy = document.querySelector("#copy");
const feedback = document.querySelector("#feedback");
copy.hidden = false;
copy.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(checksum.textContent);
    copy.textContent = "再次复制";
    feedback.dataset.state = "success";
    feedback.textContent = "已复制";
  } catch {
    feedback.dataset.state = "manual";
    feedback.textContent = "请选中上方完整校验值，手动复制。";
  }
});
