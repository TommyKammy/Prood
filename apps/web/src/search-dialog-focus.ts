export class SearchDialogFocus {
  private restoreOpener?: () => void;

  constructor(
    private readonly dialog: HTMLDialogElement,
    private readonly input: HTMLInputElement,
    private readonly cancelPending: () => void,
  ) {
    dialog.addEventListener("close", () => {
      // A queued close event may belong to an earlier opening.
      if (dialog.open) return;
      dialog.returnValue = "";
      this.cancelPending();
      this.restore();
    });
    if (
      typeof HTMLDialogElement !== "undefined" &&
      !("closedBy" in HTMLDialogElement.prototype)
    ) {
      let pressedOutside = false;
      const isOutside = (e: MouseEvent) => {
        const r = dialog.getBoundingClientRect();
        return (
          r.width > 0 &&
          (e.clientX < r.left ||
            e.clientX > r.right ||
            e.clientY < r.top ||
            e.clientY > r.bottom)
        );
      };
      dialog.addEventListener("pointerdown", (e) => {
        pressedOutside = isOutside(e);
      });
      dialog.addEventListener("pointerup", (e) => {
        if (pressedOutside && isOutside(e)) this.close();
        pressedOutside = false;
      });
    }
  }

  open(restoreOpener?: () => void): void {
    if (!this.dialog.open) {
      this.restoreOpener = restoreOpener;
      if (typeof this.dialog.showModal === "function") this.dialog.showModal();
      else this.dialog.setAttribute("open", "");
    }
    this.input.focus();
  }

  close(): void {
    this.cancelPending();
    if (typeof this.dialog.close === "function") {
      this.dialog.close();
    } else {
      this.dialog.removeAttribute("open");
      this.dialog.returnValue = "";
      this.restore();
    }
  }

  forgetOpener(): void {
    this.restoreOpener = undefined;
  }

  restore(): void {
    const restore = this.restoreOpener;
    this.forgetOpener();
    const doc = this.dialog.ownerDocument;
    const active = doc.activeElement;
    if (active === doc.body || this.dialog.contains(active)) restore?.();
  }
}
