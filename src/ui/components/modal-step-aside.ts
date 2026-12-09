/**
 * A window stepping aside while something is dragged out of it.
 *
 * Windows (Modal) sit over the split view and, while open, stop the page
 * under them taking the pointer. To let a drag that starts in a window land
 * in the split view, the window holding the drag source hides (kept in the
 * page, so the drag carries on) and the page takes the pointer again until
 * the drag ends. Call it just after the drag has started — changing the page
 * inside dragstart itself cancels the drag in some browsers.
 *
 * Returns the put-back: it shows the window again (when it's still open)
 * and leaves the page's pointer to the window. Calling it twice is harmless.
 */
export function stepModalAside(from: Element): () => void {
  const content = from.closest<HTMLElement>('[data-slot="modal-content"]');
  if (content === null) return () => {};
  // The window's own backdrop sits just before it (never another window's).
  const prev = content.previousElementSibling;
  const overlay = prev instanceof HTMLElement && prev.dataset.slot === "modal-overlay" ? [prev] : [];
  const hidden = [content, ...overlay];
  const prevVisibility = hidden.map((el) => el.style.visibility);
  hidden.forEach((el) => {
    el.style.visibility = "hidden";
  });
  const body = document.body;
  const prevPointer = body.style.pointerEvents;
  body.style.pointerEvents = "auto";
  let done = false;
  return () => {
    if (done) return;
    done = true;
    hidden.forEach((el, i) => {
      el.style.visibility = prevVisibility[i];
    });
    // A window that has closed meanwhile already put the page's pointer back.
    if (content.isConnected) body.style.pointerEvents = prevPointer;
  };
}
