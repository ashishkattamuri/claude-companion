/** Only web and mail links leave the app for the browser; file:, javascript: and the rest are dropped. */
export function isExternalLink(url: string): boolean {
  try {
    return ['http:', 'https:', 'mailto:'].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}
