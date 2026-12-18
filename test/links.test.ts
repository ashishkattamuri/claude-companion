import { describe, expect, it } from 'vitest';
import { isExternalLink } from '../src/main/links.js';

describe('isExternalLink', () => {
  it('opens web and mail links', () => {
    expect(isExternalLink('https://example.com/a?b=1')).toBe(true);
    expect(isExternalLink('http://localhost:3000')).toBe(true);
    expect(isExternalLink('mailto:someone@example.com')).toBe(true);
  });
  it('drops other schemes and junk', () => {
    expect(isExternalLink('file:///etc/passwd')).toBe(false);
    expect(isExternalLink('javascript:alert(1)')).toBe(false);
    expect(isExternalLink('not a url')).toBe(false);
  });
});
