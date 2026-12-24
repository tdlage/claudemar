import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "./Button";
import { useToast } from "./Toast";

const COPIED_FEEDBACK_MS = 2000;

interface CopyButtonProps {
  value: string;
  title: string;
  label?: string;
}

export function CopyButton({ value, title, label }: CopyButtonProps) {
  const { addToast } = useToast();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS);
    } catch {
      addToast("error", "Não foi possível copiar. Selecione o texto e copie manualmente.");
    }
  };
  const icon = copied ? <Check size={13} className="text-success" /> : <Copy size={13} />;
  if (label) {
    return (
      <Button variant="secondary" size="sm" title={title} aria-label={title} onClick={() => void copy()}>
        {icon} {copied ? "Copiado" : label}
      </Button>
    );
  }
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      onClick={() => void copy()}
      className="p-1.5 rounded text-text-muted hover:bg-accent/10 transition-colors shrink-0"
    >
      {icon}
    </button>
  );
}
