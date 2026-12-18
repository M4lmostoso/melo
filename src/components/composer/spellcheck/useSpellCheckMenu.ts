import { createElement, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { Editor } from "@tiptap/core";
import { ContextMenu, type ContextMenuItem } from "@/components/ui/ContextMenu";
import { ignoreWord, learnWord, suggest } from "@/services/spellcheck/spellcheckClient";
import { dropWordDecorations, misspellingAt, replaceMisspelling, spellDocTag } from "./SpellCheckExtension";
import { buildSpellMenuItems } from "./SpellCheckMenu";

interface OpenMenu {
  items: ContextMenuItem[];
  position: { x: number; y: number };
}

/** Keys the open menu handles itself; any other key means the user went back to typing. */
const MENU_KEYS = new Set(["ArrowUp", "ArrowDown", "Enter", "Escape"]);

const MISSPELLED_SELECTOR = ".melo-misspelled";

/**
 * Right-click on a misspelled word opens Melo's menu with suggestions.
 * Anywhere else the event is left alone (no preventDefault), so the window's
 * usual context-menu behaviour still applies. The menu renders through its
 * own portal, not `contextMenuStore`, because the composer and thread windows
 * do not mount `ContextMenuPortal`. Render `menu` next to `<EditorContent/>`.
 */
export function useSpellCheckMenu(editor: Editor | null): { menu: ReactNode } {
  const [open, setOpen] = useState<OpenMenu | null>(null);
  // Only the latest right-click may open a menu (suggest() is async).
  const requestRef = useRef(0);
  // Word of the open (or opening) menu: selecting it is part of the right-click.
  const wordRef = useRef<{ from: number; to: number } | null>(null);

  const close = useCallback(() => {
    requestRef.current++;
    wordRef.current = null;
    setOpen(null);
  }, []);

  useEffect(() => {
    if (!editor) return;

    const onContextMenu = (e: MouseEvent) => {
      if (editor.isDestroyed) return;
      // Only on the underlined word itself, not on the space or punctuation next to it.
      const target = e.target as Element | null;
      if (!target?.closest?.(MISSPELLED_SELECTOR)) return;
      const coords = editor.view.posAtCoords({ left: e.clientX, top: e.clientY });
      if (!coords) return;
      // The target check above already rules out the character after the word:
      // `pos === to` is the right half of its last letter.
      const hit = misspellingAt(editor.state, coords.pos);
      if (!hit) return;
      e.preventDefault();
      e.stopPropagation();

      const request = ++requestRef.current;
      const position = { x: e.clientX, y: e.clientY };
      const { from, to, word, language } = hit;
      wordRef.current = { from, to };

      // The document may change while the menu is open: act only if the word is still there.
      const stillThere = () =>
        !editor.isDestroyed &&
        to <= editor.state.doc.content.size &&
        editor.state.doc.textBetween(from, to) === word;

      const onReplace = (replacement: string) => {
        if (!stillThere()) return;
        replaceMisspelling(editor, { from, to }, replacement);
        editor.view.focus();
      };
      // The client clears its own cache after ignore / learn.
      const onIgnore = () => {
        dropWordDecorations(editor, word);
        spellDocTag(editor)
          .then((docTag) => ignoreWord(word, docTag))
          .catch((err) => console.warn("[spellcheck] ignore failed", err));
      };
      const onLearn = () => {
        dropWordDecorations(editor, word);
        learnWord(word).catch((err) => console.warn("[spellcheck] learn failed", err));
      };

      suggest(word, language)
        .catch((err) => {
          console.warn("[spellcheck] suggest failed", err);
          return [] as string[];
        })
        .then((suggestions) => {
          if (request !== requestRef.current || editor.isDestroyed) return;
          setOpen({
            position,
            items: buildSpellMenuItems({ suggestions, onReplace, onIgnore, onLearn }),
          });
        });
    };

    let dom: HTMLElement | null = null;
    const detach = () => {
      dom?.removeEventListener("contextmenu", onContextMenu);
      dom = null;
    };
    const attach = () => {
      detach();
      try {
        dom = editor.view.dom;
      } catch {
        return; // not mounted yet: the "mount" event attaches later
      }
      dom.addEventListener("contextmenu", onContextMenu);
    };

    // The user went back to editing: an open (or opening) menu is stale.
    const onUpdate = () => {
      if (wordRef.current) close();
    };
    const onSelectionUpdate = () => {
      const word = wordRef.current;
      if (!word) return;
      // WebKit selects the word under a right-click: that is not the user leaving it.
      const { from, to } = editor.state.selection;
      if (from >= word.from && to <= word.to) return;
      close();
    };

    attach();
    editor.on("mount", attach);
    editor.on("unmount", detach);
    editor.on("update", onUpdate);
    editor.on("selectionUpdate", onSelectionUpdate);
    return () => {
      editor.off("mount", attach);
      editor.off("unmount", detach);
      editor.off("update", onUpdate);
      editor.off("selectionUpdate", onSelectionUpdate);
      detach();
      close();
    };
  }, [editor, close]);

  // ContextMenu swallows Enter/arrows in a window capture listener: while it is
  // open, any other key closes it so the user's next Enter reaches the editor.
  const isOpen = open !== null;
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!MENU_KEYS.has(e.key)) close();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [isOpen, close]);

  const menu = open
    ? createElement(ContextMenu, { items: open.items, position: open.position, onClose: close })
    : null;
  return { menu };
}
