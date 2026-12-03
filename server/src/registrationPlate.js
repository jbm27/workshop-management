/** Compare number plates ignoring spaces, hyphens, and letter case. */
export function normaliseRegistration(value) {
  return String(value ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}
