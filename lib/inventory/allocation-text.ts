/** Plain-words summary of short lines for the admin alert (never sent to customers). Pure: safe in tests. */
export function shortAlertText(shorts: Array<{ name: string; qty: number; ref?: string | null }>): string {
  if (!shorts.length) return '';
  return shorts.map((s) => (s.name || 'item') + ' short by ' + s.qty + (s.ref ? ' (' + s.ref + ')' : '')).join('; ');
}
