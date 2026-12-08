import { expect, waitFor } from 'storybook/test';

/** Browser geometry checks shared by the header and real-shell stories. */
export async function assertCornerBadges(canvasElement: HTMLElement, count = 6): Promise<void> {
  await canvasElement.ownerDocument.fonts.ready;
  await waitFor(() => {
    const badges = canvasElement.querySelectorAll<HTMLElement>('[data-testid^="capsule-badge-"]');
    expect(badges).toHaveLength(count);
    for (const badge of badges) {
      const capsule = badge.closest<HTMLElement>('.module-capsule')!;
      const box = capsule.getBoundingClientRect();
      const corner = badge.getBoundingClientRect();
      expect(getComputedStyle(badge).position).toBe('absolute');
      expect(badge.closest('button')).not.toBeNull();
      expect(Math.abs((corner.top + corner.bottom) / 2 - box.top)).toBeLessThanOrEqual(1);
      expect(Math.abs((corner.left + corner.right) / 2 - box.right)).toBeLessThanOrEqual(1);
      expect(Number(getComputedStyle(badge).zIndex)).toBeGreaterThan(0);
      expect(corner.top).toBeLessThan(box.top);
      expect(corner.bottom).toBeGreaterThan(box.top);
      expect(corner.right).toBeGreaterThan(box.right);
      expect(corner.left).toBeLessThan(box.right);
      expect(capsule.querySelector('.module-capsule-main')!.contains(badge)).toBe(false);
      if (badge.textContent!.trim().length > 1) expect(corner.width).toBeGreaterThan(corner.height);
      // Any clipping ancestor must still fully contain the badge, including AppShell.
      for (let ancestor = badge.parentElement; ancestor; ancestor = ancestor.parentElement) {
        const style = getComputedStyle(ancestor);
        const bounds = ancestor.getBoundingClientRect();
        if (style.overflowX !== 'visible') {
          expect(corner.left).toBeGreaterThanOrEqual(bounds.left);
          expect(corner.right).toBeLessThanOrEqual(bounds.right);
        }
        if (style.overflowY !== 'visible') {
          expect(corner.top).toBeGreaterThanOrEqual(bounds.top);
          expect(corner.bottom).toBeLessThanOrEqual(bounds.bottom);
        }
      }
    }
  });
}
