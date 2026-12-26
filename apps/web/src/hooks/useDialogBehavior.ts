import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

export interface UseDialogBehaviorOptions {
  open: boolean;
  onClose: () => void;
  dialogRef: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
}

/**
 * Isolates dialog focus lifecycle from parent re-renders (e.g. 2s live ticks),
 * provides accessible focus trapping, Escape handling, and safe backdrop click dismissal.
 */
export function useDialogBehavior({
  open,
  onClose,
  dialogRef,
  initialFocusRef,
}: UseDialogBehaviorOptions) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const openerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const backdropPointerDownRef = useRef(false);

  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = open;

    if (!wasOpen && open) {
      openerRef.current = document.activeElement as HTMLElement | null;
      const prevOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';

      const raf = window.requestAnimationFrame(() => {
        if (initialFocusRef?.current) {
          initialFocusRef.current.focus();
          return;
        }
        const first = dialogRef.current?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
        first?.focus();
      });

      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          onCloseRef.current();
          return;
        }

        if (e.key === 'Tab' && dialogRef.current) {
          const focusables = Array.from(
            dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
          ).filter((el) => el.offsetParent !== null || el === document.activeElement);

          if (focusables.length === 0) {
            e.preventDefault();
            return;
          }

          const first = focusables[0]!;
          const last = focusables[focusables.length - 1]!;
          const active = document.activeElement as HTMLElement | null;

          if (!dialogRef.current.contains(active)) {
            e.preventDefault();
            (e.shiftKey ? last : first).focus();
            return;
          }

          if (e.shiftKey && active === first) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && active === last) {
            e.preventDefault();
            first.focus();
          }
        }
      };

      window.addEventListener('keydown', onKeyDown);

      return () => {
        window.cancelAnimationFrame(raf);
        window.removeEventListener('keydown', onKeyDown);
        document.body.style.overflow = prevOverflow;
        // Restore focus only on unmount-while-open or genuine close below
      };
    }

    if (wasOpen && !open) {
      document.body.style.overflow = '';
      const opener = openerRef.current;
      openerRef.current = null;
      if (opener && opener.isConnected) {
        window.requestAnimationFrame(() => opener.focus());
      }
    }
    return undefined;
  }, [open, dialogRef, initialFocusRef]);

  // Restore focus if the component unmounts while open
  useEffect(() => {
    return () => {
      document.body.style.overflow = '';
      if (wasOpenRef.current && openerRef.current?.isConnected) {
        openerRef.current.focus();
      }
    };
  }, []);

  return {
    backdropProps: {
      onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => {
        backdropPointerDownRef.current = e.target === e.currentTarget;
      },
      onClick: (e: React.MouseEvent<HTMLDivElement>) => {
        if (backdropPointerDownRef.current && e.target === e.currentTarget) {
          onCloseRef.current();
        }
        backdropPointerDownRef.current = false;
      },
    },
  };
}
