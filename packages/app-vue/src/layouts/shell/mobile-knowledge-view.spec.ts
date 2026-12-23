import { describe, expect, it } from 'vitest';
import {
  MOBILE_KNOWLEDGE_MESSAGE_KEYS,
  MOBILE_KNOWLEDGE_SEARCH_DEBOUNCE_MS,
  formatMobileKnowledgeUpdatedAt,
  hasMobileKnowledgeQuery,
  normalizeMobileKnowledgeQuery,
  renderMobileKnowledgeMarkdown,
  resolveMobileKnowledgeAction,
  resolveMobileKnowledgeActionLabelKey,
  resolveMobileKnowledgeBlockingState,
  resolveMobileKnowledgeMessageKey,
  resolveMobileKnowledgeReaderErrorState,
} from './mobile-knowledge-view';
import { isMobileKnowledgeHomeActive } from './mobile-business-home';

describe('mobile knowledge view state mapping', () => {
  it('maps availability to blocking page states and unlocks only when ready', () => {
    expect(MOBILE_KNOWLEDGE_SEARCH_DEBOUNCE_MS).toBe(300);
    expect(resolveMobileKnowledgeBlockingState('ready')).toBeNull();
    expect(resolveMobileKnowledgeBlockingState('unpaired')).toBe('unpaired');
    expect(resolveMobileKnowledgeBlockingState('desktop-offline')).toBe('desktop-offline');
    expect(resolveMobileKnowledgeBlockingState('no-vault')).toBe('no-vault');
    expect(resolveMobileKnowledgeBlockingState('no-permission')).toBe('no-permission');
    expect(resolveMobileKnowledgeBlockingState('unexpected')).toBe('desktop-offline');
  });

  it('covers every page state message key and action', () => {
    expect(resolveMobileKnowledgeMessageKey('initial')).toBe(MOBILE_KNOWLEDGE_MESSAGE_KEYS.initial);
    expect(resolveMobileKnowledgeMessageKey('empty')).toBe(MOBILE_KNOWLEDGE_MESSAGE_KEYS.empty);
    expect(resolveMobileKnowledgeMessageKey('unpaired')).toBe('shell.mobile.knowledge.unpaired');
    expect(resolveMobileKnowledgeMessageKey('desktop-offline')).toBe(
      'shell.mobile.knowledge.desktopOffline',
    );
    expect(resolveMobileKnowledgeMessageKey('no-vault')).toBe('shell.mobile.knowledge.noVault');
    expect(resolveMobileKnowledgeMessageKey('no-permission')).toBe(
      'shell.mobile.knowledge.noPermission',
    );
    expect(resolveMobileKnowledgeMessageKey('document-invalid')).toBe(
      'shell.mobile.knowledge.documentInvalid',
    );
    expect(resolveMobileKnowledgeMessageKey('read-failed')).toBe(
      'shell.mobile.knowledge.readFailed',
    );

    expect(resolveMobileKnowledgeAction('unpaired')).toBe('connect');
    expect(resolveMobileKnowledgeAction('no-permission')).toBe('connect');
    expect(resolveMobileKnowledgeAction('desktop-offline')).toBe('retry');
    expect(resolveMobileKnowledgeAction('initial')).toBeNull();
    expect(resolveMobileKnowledgeAction('empty')).toBeNull();
    expect(resolveMobileKnowledgeAction('no-vault')).toBeNull();
    expect(resolveMobileKnowledgeActionLabelKey('connect')).toBe(
      'shell.mobile.knowledge.connectAction',
    );
    expect(resolveMobileKnowledgeActionLabelKey('retry')).toBe(
      'shell.mobile.knowledge.retryAction',
    );
  });

  it('maps reader failures and keeps invalid/failed distinct', () => {
    expect(resolveMobileKnowledgeReaderErrorState('document-invalid')).toBe('document-invalid');
    expect(resolveMobileKnowledgeReaderErrorState('read-failed')).toBe('read-failed');
    expect(resolveMobileKnowledgeReaderErrorState('desktop-offline')).toBe('read-failed');
  });

  it('normalizes queries and formats updated time deterministically', () => {
    expect(normalizeMobileKnowledgeQuery('  note  ')).toBe('note');
    expect(normalizeMobileKnowledgeQuery('   ')).toBe('');
    expect(hasMobileKnowledgeQuery('  ')).toBe(false);
    expect(hasMobileKnowledgeQuery(' note ')).toBe(true);
    expect(formatMobileKnowledgeUpdatedAt('2026-12-23T09:05:00.000Z')).toBe('2026-12-23 09:05');
    expect(formatMobileKnowledgeUpdatedAt('not-a-date')).toBe('');
    expect(formatMobileKnowledgeUpdatedAt(null)).toBe('');
  });

  it('only shows the knowledge home inside the business root', () => {
    expect(isMobileKnowledgeHomeActive(true, true)).toBe(true);
    expect(isMobileKnowledgeHomeActive(true, false)).toBe(false);
    expect(isMobileKnowledgeHomeActive(false, true)).toBe(false);
  });
});

describe('mobile knowledge safe markdown renderer', () => {
  it('disables raw HTML and scripts', () => {
    const html = renderMobileKnowledgeMarkdown(
      '# Title\n\n<script>alert(1)</script>\n\n<b>raw</b>',
    );
    expect(html).toContain('<h1>Title</h1>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<b>raw</b>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('blocks local paths and never auto-loads remote images', () => {
    const html = renderMobileKnowledgeMarkdown(
      [
        '[local](/etc/passwd)',
        '[relative](../secret.md)',
        '[file](file:///etc/passwd)',
        '![remote](https://evil.example/image.png)',
        '![local](/tmp/a.png)',
        '[web](https://example.com/doc)',
      ].join('\n\n'),
    );
    expect(html).not.toContain('href="/etc/passwd"');
    expect(html).not.toContain('href="../secret.md"');
    expect(html).not.toContain('href="file:');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('src=');
    expect(html).not.toContain('evil.example/image.png');
    expect(html).toContain('href="https://example.com/doc"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it('strips frontmatter and returns empty for non-content', () => {
    expect(renderMobileKnowledgeMarkdown('')).toBe('');
    const html = renderMobileKnowledgeMarkdown('---\ntitle: Secret\n---\n\nBody');
    expect(html).not.toContain('Secret');
    expect(html).toContain('Body');
  });
});
