import { useEffect, useRef, useState } from "react";
import { loadMonaco } from "./monacoLoader";

/*
 * v112: CodePad editor. Monaco (VS Code editor) when it loads, otherwise a
 * plain text area. Pastes are counted (onPaste(chars)) for the HR report.
 */
const MIN_BLOCKED_PASTE = 20; // short pastes (a variable name...) are fine

function sameText(a, b) {
  const x = String(a || "").replace(/\s+/g, " ").trim();
  const y = String(b || "").replace(/\s+/g, " ").trim();
  return Boolean(x) && (x === y || y.includes(x));
}

export default function CodeEditor({
  value,
  language = "python",
  onChange,
  onPaste,
  readOnly = false,
  height = 420,
  // v119: block pasting code that was copied OUTSIDE this editor
  blockExternalPaste = false,
  onBlockedPaste,
}) {
  const boxRef = useRef(null);
  const editorRef = useRef(null);
  const changeRef = useRef(onChange);
  const pasteRef = useRef(onPaste);
  const settingRef = useRef(false);
  const [mode, setMode] = useState("loading"); // loading | monaco | plain
  const internalCopyRef = useRef(""); // the last text copied / cut INSIDE this editor
  const blockRef = useRef(blockExternalPaste);
  const blockedRef = useRef(onBlockedPaste);

  changeRef.current = onChange;
  pasteRef.current = onPaste;
  blockRef.current = blockExternalPaste;
  blockedRef.current = onBlockedPaste;

  // copy / cut / paste are caught before the editor sees them (capture phase)
  useEffect(() => {
    const box = boxRef.current?.parentElement;
    if (!box) return undefined;
    const selectedText = () => {
      const editor = editorRef.current;
      if (editor) {
        const sel = editor.getSelection();
        if (sel && !sel.isEmpty()) return editor.getModel().getValueInRange(sel);
        const line = sel ? editor.getModel().getLineContent(sel.startLineNumber) : "";
        return line; // Monaco copies the whole line when nothing is selected
      }
      const ta = box.querySelector("textarea");
      return ta ? ta.value.slice(ta.selectionStart, ta.selectionEnd) : "";
    };
    const onCopy = () => {
      internalCopyRef.current = selectedText();
    };
    const onPasteCapture = (event) => {
      if (!blockRef.current) return;
      const text = event.clipboardData?.getData("text") || "";
      if (text.trim().length < MIN_BLOCKED_PASTE || sameText(text, internalCopyRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      blockedRef.current?.(text.length);
    };
    const onDrop = (event) => {
      if (!blockRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      blockedRef.current?.(0);
    };
    box.addEventListener("copy", onCopy, true);
    box.addEventListener("cut", onCopy, true);
    box.addEventListener("paste", onPasteCapture, true);
    box.addEventListener("drop", onDrop, true);
    return () => {
      box.removeEventListener("copy", onCopy, true);
      box.removeEventListener("cut", onCopy, true);
      box.removeEventListener("paste", onPasteCapture, true);
      box.removeEventListener("drop", onDrop, true);
    };
  }, [mode]);

  useEffect(() => {
    let disposed = false;
    loadMonaco()
      .then((monaco) => {
        if (disposed || !boxRef.current) return;
        const editor = monaco.editor.create(boxRef.current, {
          value: value || "",
          language,
          theme: "vs-dark",
          automaticLayout: true,
          minimap: { enabled: false },
          fontSize: 14,
          tabSize: 4,
          scrollBeyondLastLine: false,
          readOnly,
          wordWrap: "on",
          dragAndDrop: !blockExternalPaste,
          dropIntoEditor: { enabled: !blockExternalPaste },
        });
        // remember what is copied with the keyboard / menu inside the editor
        editor.onKeyDown((e) => {
          const key = e.browserEvent?.key?.toLowerCase();
          if ((e.ctrlKey || e.metaKey) && (key === "c" || key === "x")) {
            const sel = editor.getSelection();
            internalCopyRef.current =
              sel && !sel.isEmpty() ? editor.getModel().getValueInRange(sel) : editor.getModel().getLineContent(sel.startLineNumber);
          }
        });
        editor.onDidChangeModelContent(() => {
          if (!settingRef.current) changeRef.current?.(editor.getValue());
        });
        editor.onDidPaste((e) => {
          let text = "";
          try {
            text = editor.getModel().getValueInRange(e.range);
          } catch {
            text = "";
          }
          // v119: right-click -> Paste does not fire a paste event: undo it here
          if (blockRef.current && text.trim().length >= MIN_BLOCKED_PASTE && !sameText(text, internalCopyRef.current)) {
            editor.trigger("anti-cheat", "undo", null);
            blockedRef.current?.(text.length);
            return;
          }
          pasteRef.current?.(text.length);
        });
        editorRef.current = editor;
        setMode("monaco");
      })
      .catch((err) => {
        console.warn("Monaco editor not available, using the plain editor:", err?.message || err);
        if (!disposed) setMode("plain");
      });
    return () => {
      disposed = true;
      try {
        editorRef.current?.getModel()?.dispose();
        editorRef.current?.dispose();
      } catch {}
      editorRef.current = null;
    };
    // created once
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // outside value change (question / language switched)
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    if (editor.getValue() !== (value || "")) {
      settingRef.current = true;
      editor.setValue(value || "");
      settingRef.current = false;
    }
  }, [value, mode]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !window.monaco) return;
    window.monaco.editor.setModelLanguage(editor.getModel(), language);
  }, [language, mode]);

  useEffect(() => {
    editorRef.current?.updateOptions({ readOnly });
  }, [readOnly, mode]);

  return (
    <div className="relative rounded-xl overflow-hidden border border-slate-700 bg-[#1e1e1e]" style={{ height }} data-codepad-editor="1">
      <div ref={boxRef} className={mode === "monaco" ? "absolute inset-0" : "hidden"} data-testid="monaco-box" />
      {mode === "plain" && (
        <textarea
          data-testid="plain-editor"
          className="absolute inset-0 w-full h-full p-3 bg-[#1e1e1e] text-slate-100 font-mono text-sm outline-none resize-none"
          spellCheck={false}
          value={value || ""}
          readOnly={readOnly}
          onChange={(e) => onChange?.(e.target.value)}
          onPaste={(e) => {
            if (!e.defaultPrevented) onPaste?.((e.clipboardData?.getData("text") || "").length);
          }}
          onKeyDown={(e) => {
            if (e.key === "Tab") {
              e.preventDefault();
              const el = e.target;
              const start = el.selectionStart;
              const next = el.value.slice(0, start) + "    " + el.value.slice(el.selectionEnd);
              onChange?.(next);
              requestAnimationFrame(() => {
                el.selectionStart = el.selectionEnd = start + 4;
              });
            }
          }}
        />
      )}
      {mode === "loading" && (
        <div className="absolute inset-0 flex items-center justify-center text-slate-400 text-sm">
          Loading the code editor...
        </div>
      )}
    </div>
  );
}
