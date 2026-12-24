import { useId } from "react";
import { Checkbox, Radio } from "../../vendor/dantui";
import { sameTarget } from "../../lib/target";
import type { ConnectorAccess, ConnectorTarget } from "../../lib/types";

interface AccessFieldsProps {
  available: ConnectorTarget[];
  access: ConnectorAccess;
  onChange: (access: ConnectorAccess) => void;
  mayAct: boolean;
  disabled: boolean;
}

export function AccessFields({ available, access, onChange, mayAct, disabled }: AccessFieldsProps) {
  const permission = useId();
  const toggle = (target: ConnectorTarget, checked: boolean) => {
    const others = access.targets.filter((entry) => !sameTarget(entry, target));
    onChange({ ...access, targets: checked ? [...others, target] : others });
  };
  const groups = [
    { type: "project", label: "Projetos" },
    { type: "agent", label: "Agentes" },
  ].map((group) => ({ ...group, targets: available.filter((target) => target.type === group.type) }))
    .filter((group) => group.targets.length > 0);
  return (
    <div className="space-y-5 text-sm">
      <div className="space-y-3">
        <p className="font-medium text-text-primary">O que o Claude pode ver</p>
        <div className="max-h-64 overflow-y-auto border border-border rounded-md px-3 py-2 space-y-3">
          {groups.map((group) => (
            <fieldset key={group.type} disabled={disabled}>
              <legend className="eyebrow">{group.label}</legend>
              {group.targets.map((target) => (
                <Checkbox
                  key={target.name}
                  label={target.name}
                  checked={access.targets.some((entry) => sameTarget(entry, target))}
                  onChange={(event) => toggle(target, event.target.checked)}
                />
              ))}
            </fieldset>
          ))}
        </div>
      </div>
      {mayAct && (
        <fieldset disabled={disabled} className="space-y-1">
          <legend className="font-medium text-text-primary">O que ele pode fazer</legend>
          <Radio
            name={permission}
            label="Só acompanhar"
            hint="Vê o estado, a última mensagem e as perguntas dos itens marcados."
            checked={!access.canAct}
            onChange={() => onChange({ ...access, canAct: false, autoApprove: false })}
          />
          <Radio
            name={permission}
            label="Acompanhar e agir"
            hint="Também envia pedidos e responde perguntas em seu nome. Comandos e edições param e esperam a sua aprovação no painel."
            checked={access.canAct}
            onChange={() => onChange({ ...access, canAct: true })}
          />
          {access.canAct && (
            <div className="pl-6">
              <Checkbox
                label="Executar sem pedir aprovação"
                hint="Os pedidos rodam comandos e alteram arquivos no servidor sem parar para confirmar. Quem controlar a sua conta do Claude terá esse poder."
                checked={access.autoApprove}
                onChange={(event) => onChange({ ...access, autoApprove: event.target.checked })}
              />
            </div>
          )}
        </fieldset>
      )}
    </div>
  );
}
