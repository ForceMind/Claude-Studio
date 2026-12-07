const field = 'ch-ua-high-entropy-values';

// Permissions-Policy is a Structured Fields dictionary. Commas in quoted
// values belong to the current entry, and other directives must stay intact.
const entries = /(?:[^",]|"(?:[^"\\]|\\.)*")+/g;
const target = new RegExp('^\\s*' + field + '\\s*(?:[=;]|$)', 'i');

export function restrictDetailedClientHints(headers: Record<string, string[]>): Record<string, string[]> {
  const result = { ...headers };
  const policies = Object.keys(headers).filter(key => key.toLowerCase() === 'permissions-policy');
  const remaining = policies.flatMap(key => {
    delete result[key];
    return headers[key].flatMap(value => (value.match(entries) ?? []).filter(entry => !target.test(entry)));
  });
  result['Permissions-Policy'] = [...remaining.map(entry => entry.trim()).filter(Boolean), field + '=()'];
  return result;
}
