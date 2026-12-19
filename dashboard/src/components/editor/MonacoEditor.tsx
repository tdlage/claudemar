import { useRef, useCallback, useEffect } from "react";
import { useTheme } from "../../hooks/useTheme";
import { useMobile } from "../../hooks/useMobile";
import Editor, { type BeforeMount, type OnMount } from "@monaco-editor/react";
import type { editor as MonacoEditor } from "monaco-editor";
import { readThemeTokens, whenMonoFontReady, withAlpha } from "../../lib/themeTokens";

type Monaco = Parameters<BeforeMount>[0];

const EDITOR_THEME = "claudemar";

function applyEditorTheme(monaco: Monaco, base: "vs" | "vs-dark"): void {
  const t = readThemeTokens();
  monaco.editor.defineTheme(EDITOR_THEME, {
    base,
    inherit: true,
    rules: [],
    colors: {
      "editor.background": t.surface,
      "editor.foreground": t.text,
      "editorLineNumber.foreground": t.border,
      "editorLineNumber.activeForeground": t.text,
      "editor.lineHighlightBackground": t.alt,
      "editor.lineHighlightBorder": t.alt,
      "editor.selectionBackground": withAlpha(t.brand, 0.25),
      "editor.inactiveSelectionBackground": withAlpha(t.brand, 0.14),
      "editorCursor.foreground": t.brand,
      "editorIndentGuide.background1": t.rail,
      "editorWidget.background": t.surface,
      "editorWidget.border": t.rail,
      "scrollbarSlider.background": withAlpha(t.border, 0.35),
      "scrollbarSlider.hoverBackground": withAlpha(t.border, 0.55),
    },
  });
  monaco.editor.setTheme(EDITOR_THEME);
}

interface MonacoEditorProps {
  content: string;
  onChange: (value: string) => void;
  language?: string;
  readOnly?: boolean;
  onSave?: () => void;
  goToLine?: number;
}

const EXT_LANGUAGE_MAP: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".json": "json",
  ".md": "markdown",
  ".py": "python",
  ".sh": "shell",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".css": "css",
  ".html": "html",
  ".xml": "xml",
  ".sql": "sql",
  ".toml": "ini",
  ".env": "ini",
};

export function detectLanguage(filePath: string): string {
  const ext = filePath.includes(".")
    ? `.${filePath.split(".").pop()}`
    : "";
  return EXT_LANGUAGE_MAP[ext] || "plaintext";
}

export function MonacoEditorWrapper({
  content,
  onChange,
  language = "plaintext",
  readOnly = false,
  onSave,
  goToLine,
}: MonacoEditorProps) {
  const mobile = useMobile();
  const { theme } = useTheme();
  const editorRef = useRef<MonacoEditor.IStandaloneCodeEditor | null>(null);
  const monacoRef = useRef<Monaco | null>(null);
  const editorBase = theme === "paper" ? "vs" : "vs-dark";

  const handleBeforeMount: BeforeMount = useCallback((monaco) => {
    monacoRef.current = monaco;
    applyEditorTheme(monaco, editorBase);
    void whenMonoFontReady(readThemeTokens()).then(() => monaco.editor.remeasureFonts());
  }, [editorBase]);

  useEffect(() => {
    if (monacoRef.current) applyEditorTheme(monacoRef.current, editorBase);
  }, [editorBase]);
  const mobileEditorRef = useRef<HTMLTextAreaElement>(null);

  const handleMount: OnMount = useCallback(
    (editor, monaco) => {
      editorRef.current = editor;

      editor.addCommand(
        monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS,
        () => onSave?.(),
      );

      editor.focus();
    },
    [onSave],
  );

  useEffect(() => {
    if (mobile && mobileEditorRef.current && goToLine) {
      const editor = mobileEditorRef.current;
      const offset = editor.value.split("\n").slice(0, goToLine - 1).reduce((total, line) => total + line.length + 1, 0);
      editor.setSelectionRange(offset, offset);
      editor.scrollTop = Math.max(0, goToLine - 3) * 24;
      return;
    }
    if (!editorRef.current || !goToLine) return;
    editorRef.current.revealLineInCenter(goToLine);
    editorRef.current.setPosition({ lineNumber: goToLine, column: 1 });
    editorRef.current.focus();
  }, [goToLine, mobile]);

  const handleChange = useCallback(
    (value: string | undefined) => {
      onChange(value ?? "");
    },
    [onChange],
  );

  if (mobile) return <textarea
    ref={mobileEditorRef} aria-label="Conteúdo do arquivo" value={content} onChange={(event) => onChange(event.target.value)}
    readOnly={readOnly} spellCheck={false} autoCapitalize="off" autoCorrect="off"
    onKeyDown={(event) => { if ((event.ctrlKey || event.metaKey) && event.key === "s") { event.preventDefault(); onSave?.(); } }}
    className="w-full h-full min-h-0 resize-none bg-bg p-3 font-mono text-base leading-6 text-text-primary focus:outline-none"
  />;

  return (
    <Editor
      height="100%"
      language={language}
      value={content}
      theme={EDITOR_THEME}
      onChange={handleChange}
      beforeMount={handleBeforeMount}
      onMount={handleMount}
      options={{
        readOnly,
        minimap: { enabled: false },
        fontSize: 13,
        fontFamily: readThemeTokens().fontMono,
        lineNumbers: "on",
        scrollBeyondLastLine: false,
        wordWrap: "on",
        automaticLayout: true,
        tabSize: 2,
        renderWhitespace: "selection",
        padding: { top: 8 },
      }}
      loading={
        <div className="flex items-center justify-center h-full text-text-muted text-sm">
          Carregando editor…
        </div>
      }
    />
  );
}
