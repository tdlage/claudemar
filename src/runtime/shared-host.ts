import { config } from "../config.js";

export function sharedHostInstruction(): string {
  return [
    "Este servidor é compartilhado: o Claudemar e as sessões de outros projetos e agentes rodam com o mesmo usuário do sistema que você.",
    `O processo que hospeda esta sessão tem PID ${process.pid} e o painel do Claudemar escuta na porta ${config.dashboardPort}: nunca sinalize, pare ou reinicie esse processo nem o que estiver escutando nessa porta.`,
    "Encerre apenas processos que você mesmo iniciou nesta tarefa, pelo PID exato (guarde-o ao iniciar, por exemplo com `$!`).",
    "Nunca encerre processos por nome ou padrão (`pkill -f`, `pkill node`, `killall node`), em massa (`kill -9 -1`, `pkill -u`) nem pela porta (`kill $(lsof -ti:PORTA)`, `fuser -k`, `kill-port`) sem antes confirmar que cada PID atingido é de um processo seu.",
    "Se a porta que você quer usar já estiver ocupada por um processo que não é seu, escolha outra porta.",
  ].join(" ");
}
