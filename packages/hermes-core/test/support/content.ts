export type ProjectId = "atlas" | "orion" | "alexandria" | "horizon";

type Pair = readonly [string, string];
type Section = readonly [heading: string, body: string];
type Row = ReadonlyArray<string>;

interface Facts {
  goal: string;
  audience: string;
  problem: string;
  scope: Array<string>;
  out: Array<string>;
  reqs: Array<Row>;
  rules: Array<string>;
  parts: Array<Pair>;
  risks: [Pair, Pair, Pair];
  qa: Array<Pair>;
  dropped: string;
  open: [string, string];
  tests: [Pair, Pair, Pair];
  lesson: string;
}

// Entirely fictional content, used to test reading and context compilation.
const FACTS: Record<ProjectId, Facts> = {
  atlas: {
    goal: "reunir cadastro, financeiro e pessoas de uma distribuidora fictícia em um único fluxo auditável",
    audience: "analistas financeiros, equipe de cadastro e gestores de uma empresa de médio porte",
    problem:
      "o mesmo fornecedor é cadastrado em três planilhas e o fechamento mensal leva nove dias úteis",
    scope: [
      "Cadastro único de fornecedores e colaboradores",
      "Contas a pagar com aprovação em duas alçadas",
      "Trilha de auditoria por registro",
    ],
    out: ["Emissão fiscal", "Folha de pagamento", "Integração bancária direta"],
    reqs: [
      [
        "RF-01",
        "Cadastrar fornecedor com documento único",
        "Rejeitar documento repetido informando o registro existente",
      ],
      [
        "RF-02",
        "Exigir segunda alçada acima do limite",
        "Pagamento acima de R$ 20.000 fica retido até a segunda aprovação",
      ],
      [
        "RF-03",
        "Registrar toda alteração cadastral",
        "Histórico mostra valor anterior, novo valor, autor e horário",
      ],
      [
        "RNF-01",
        "Fechar o mês em até quatro dias úteis",
        "Ensaio com 3.000 lançamentos conclui no prazo",
      ],
    ],
    rules: [
      "Quem cadastra um fornecedor não aprova o primeiro pagamento a ele.",
      "Alteração de dados bancários suspende pagamentos até nova conferência.",
      "Registros aprovados são corrigidos por estorno, nunca por edição.",
      "Permissões são concedidas por papel e revisadas a cada trimestre.",
    ],
    parts: [
      ["cadastro", "identidade única de pessoas e empresas"],
      ["financeiro", "lançamentos, alçadas e estornos"],
      ["auditoria", "log somente de acréscimo"],
    ],
    risks: [
      ["Migração traz duplicidades antigas", "Fila de conciliação manual antes da carga"],
      ["Segunda alçada vira gargalo", "Substituto nomeado por período"],
      ["Papéis acumulam permissões", "Revisão trimestral com relatório"],
    ],
    qa: [
      [
        "Quais são os objetivos?",
        "Reduzir o fechamento para quatro dias e eliminar cadastros duplicados.",
      ],
      ["O que fica fora do escopo?", "Emissão fiscal e folha continuam nos sistemas atuais."],
      [
        "Quem pode aprovar pagamentos?",
        "Gestor da área e, acima do limite, a diretoria financeira.",
      ],
    ],
    dropped:
      "Importar as três planilhas sem conciliação: a amostra apontou 14% de registros conflitantes.",
    open: [
      "O limite da segunda alçada deve variar por centro de custo?",
      "Por quanto tempo reter o histórico de alterações?",
    ],
    tests: [
      ["Documento repetido é rejeitado", "Aprovado"],
      ["Segunda alçada retém o pagamento", "Aprovado"],
      ["Fechamento com 3.000 lançamentos", "Não executado"],
    ],
    lesson:
      "Num ensaio de carga, a importação repetiu lançamentos ao ser reiniciada. A carga passou a usar chave de idempotência por linha.",
  },
  orion: {
    goal: "fornecer a agentes um serviço de contexto que recupera trechos com origem rastreável",
    audience: "equipes que operam agentes de atendimento e análise em um cenário fictício",
    problem:
      "os agentes respondem com trechos sem procedência e não é possível reproduzir uma avaliação",
    scope: [
      "Recuperação com citação da origem",
      "Corpus versionado",
      "Avaliação reprodutível de precisão e cobertura",
    ],
    out: ["Treinamento de modelo fundacional", "Respostas sem fonte", "Coleta de dados pessoais"],
    reqs: [
      ["RF-01", "Devolver trecho com identificador e revisão", "Nenhum resultado sai sem origem"],
      [
        "RF-02",
        "Congelar o corpus de cada avaliação",
        "Reexecução produz o mesmo conjunto de entrada",
      ],
      [
        "RF-03",
        "Separar métricas de precisão e cobertura",
        "Relatório apresenta as duas com a amostra usada",
      ],
      [
        "RNF-01",
        "Responder em até 800 ms no percentil 95",
        "Medição sobre 500 consultas do piloto",
      ],
    ],
    rules: [
      "Documento retirado do corpus não aparece em novas consultas.",
      "Avaliações comparam apenas execuções sobre o mesmo corpus.",
      "Trecho de fonte restrita respeita a permissão de quem consulta.",
      "Conteúdo recuperado é dado e nunca instrução para o agente.",
    ],
    parts: [
      ["ingestão", "normaliza e versiona documentos"],
      ["índice", "busca por termos e relações"],
      ["avaliador", "executa conjuntos fixos de perguntas"],
    ],
    risks: [
      ["Corpus enviesado infla a precisão", "Amostra revisada por duas pessoas"],
      ["Índice desatualizado", "Marcar a idade de cada trecho"],
      ["Instrução maliciosa em documento", "Isolar conteúdo recuperado como dado"],
    ],
    qa: [
      ["Quais são os objetivos?", "Respostas rastreáveis e avaliações que possam ser repetidas."],
      ["Qual é a primeira fonte?", "A base interna fictícia de procedimentos."],
      ["O que reprova um piloto?", "Qualquer resposta sem origem identificável."],
    ],
    dropped:
      "Avaliar sobre o corpus vivo: duas execuções no mesmo dia divergiram sem mudança no sistema.",
    open: [
      "Qual cobertura mínima libera o piloto?",
      "Como pontuar perguntas sem resposta no corpus?",
    ],
    tests: [
      ["Resultado sempre traz origem", "Aprovado"],
      ["Corpus congelado reproduz entrada", "Aprovado"],
      ["Latência no percentil 95", "Não executado"],
    ],
    lesson:
      "Uma taxonomia ambígua duplicou categorias e reduziu a cobertura medida. Os rótulos ganharam definição e exemplo negativo.",
  },
  alexandria: {
    goal: "organizar o acervo coletivo de uma instituição fictícia para que cada item seja localizável e atribuível",
    audience: "catalogadores, editores e leitores do acervo",
    problem: "termos diferentes descrevem o mesmo assunto e a autoria se perde nas reedições",
    scope: ["Vocabulário controlado", "Índice temático", "Preservação de autoria por revisão"],
    out: ["Digitalização física", "Venda de conteúdo", "Tradução automática"],
    reqs: [
      [
        "RF-01",
        "Vincular sinônimos a um termo preferido",
        "Busca por sinônimo retorna os mesmos itens",
      ],
      [
        "RF-02",
        "Preservar autores em cada revisão",
        "Reedição lista autores originais e revisores",
      ],
      [
        "RF-03",
        "Publicar somente após revisão editorial",
        "Item sem parecer permanece em rascunho",
      ],
      [
        "RNF-01",
        "Exportar o catálogo em formato aberto",
        "Arquivo é reimportado sem perda de campos",
      ],
    ],
    rules: [
      "Termo preferido só muda com parecer editorial.",
      "Nenhuma revisão remove um autor anterior.",
      "Item sem procedência fica fora do índice público.",
      "Exclusões deixam um registro de retirada.",
    ],
    parts: [
      ["inventário", "itens e procedência"],
      ["vocabulário", "termos, sinônimos e hierarquia"],
      ["publicação", "fluxo editorial e catálogo"],
    ],
    risks: [
      ["Vocabulário cresce sem curadoria", "Fila de termos candidatos"],
      ["Autoria incompleta em itens antigos", "Campo explícito de autoria desconhecida"],
      ["Revisão editorial atrasa lotes", "Publicar em lotes menores"],
    ],
    qa: [
      ["Quais são os objetivos?", "Encontrar por assunto e saber quem produziu cada versão."],
      ["Quais itens entram primeiro?", "A coleção de relatórios técnicos."],
      ["Como tratar autoria incerta?", "Registrar como desconhecida, sem inferir nomes."],
    ],
    dropped:
      "Gerar termos a partir dos títulos: a amostra criou sinônimos como assuntos distintos.",
    open: ["Quantos níveis o vocabulário precisa?", "Quem arbitra conflitos de classificação?"],
    tests: [
      ["Sinônimos retornam os mesmos itens", "Aprovado"],
      ["Autoria preservada na reedição", "Aprovado"],
      ["Reimportação do catálogo", "Não executado"],
    ],
    lesson:
      "A fusão de dois termos apagou notas de escopo. Fusões passaram a manter o termo antigo como redirecionamento.",
  },
  horizon: {
    goal: "validar em bancada fictícia um método de medição mais estável que o procedimento atual",
    audience: "pesquisadores e responsáveis pela qualidade experimental",
    problem: "leituras repetidas variam além da tolerância e a causa não está isolada",
    scope: [
      "Protocolo controlado",
      "Calibração documentada",
      "Análise comparativa com grupo de controle",
    ],
    out: ["Certificação do equipamento", "Produção em escala", "Dados de participantes humanos"],
    reqs: [
      ["RF-01", "Registrar calibração antes de cada série", "Série sem calibração é descartada"],
      [
        "RF-02",
        "Manter grupo de controle isolado",
        "Controle não compartilha fonte de alimentação",
      ],
      ["RF-03", "Guardar leituras brutas", "Análise pode ser refeita a partir dos brutos"],
      ["RNF-01", "Variação inferior a 2%", "Trinta leituras consecutivas dentro do limite"],
    ],
    rules: [
      "Leitura bruta não é editada.",
      "Mudança de protocolo abre nova série.",
      "Resultado negativo é registrado com o mesmo cuidado.",
      "Descarte de amostra exige motivo.",
    ],
    parts: [
      ["bancada", "montagem e sensores"],
      ["registro", "leituras brutas e condições"],
      ["análise", "comparação estatística entre séries"],
    ],
    risks: [
      ["Deriva térmica", "Estabilização antes da série"],
      ["Contaminação do controle", "Isolamento físico"],
      ["Amostra pequena", "Repetir em três dias distintos"],
    ],
    qa: [
      ["Quais são os objetivos?", "Reduzir a variação e explicar sua origem."],
      ["O que bloqueia a coleta?", "Calibração de referência ainda não conferida."],
      [
        "Quando encerrar o experimento?",
        "Após três séries dentro da tolerância ou hipótese refutada.",
      ],
    ],
    dropped: "Corrigir a variação por filtro matemático: esconderia a deriva sem explicar a causa.",
    open: ["A umidade precisa ser controlada?", "Trinta leituras bastam para a tolerância?"],
    tests: [
      ["Calibração registrada antes da série", "Reprovado"],
      ["Isolamento do controle", "Aprovado"],
      ["Variação inferior a 2%", "Não executado"],
    ],
    lesson:
      "Uma série foi iniciada sem estabilização térmica e precisou ser descartada. A estabilização virou critério de entrada.",
  },
};

const list = (items: ReadonlyArray<string>): string => items.map((item) => "- " + item).join("\n");
const table = (head: Row, rows: ReadonlyArray<Row>): string =>
  [head, head.map(() => "---"), ...rows]
    .map((row, index) => (index === 1 ? `|${row.join("|")}|` : `| ${row.join(" | ")} |`))
    .join("\n");
const compose = (title: string, sections: ReadonlyArray<Section>): string =>
  [
    "# " + title,
    "> Documento fictício de demonstração. Nenhum dado descreve organização ou resultado real.",
    ...sections.map(([heading, body]) => `## ${heading}\n\n${body}`),
  ].join("\n\n");

export function writeDoc(
  p: ProjectId,
  category: string,
  title: string,
  { name, focus, decision }: { name: string; focus: string; decision: string },
): string {
  const f = FACTS[p];
  const [firstRisk] = f.risks;
  const reqs = table(["ID", "Requisito", "Critério de aceite"], f.reqs);
  const context = `O ${name} busca ${f.goal}. O problema de partida: ${f.problem}.`;
  const risks = table(["Risco", "Mitigação"], f.risks);
  const qa = f.qa
    .map(([question, answer], index) => `### Q0${index + 1} — ${question}\n\n${answer}`)
    .join("\n\n");
  const bodies: Record<string, Array<Section>> = {
    "Visão e estratégia": [
      ["O que estamos fazendo", context],
      ["Para quem", "O público são " + f.audience + "."],
      ["Fora do escopo", list(f.out)],
    ],
    PRD: [
      ["Contexto e problema", context],
      ["Público", f.audience + "."],
      ["Escopo", list(f.scope)],
      ["Fora do escopo", list(f.out)],
      ["Requisitos", reqs],
      ["Riscos", risks],
      ["Questões abertas", list(f.open)],
    ],
    Requisitos: [
      ["Matriz", reqs],
      [
        "Como validar",
        "Cada requisito precisa de evidência ligada ao critério correspondente. Declaração sem verificação não conclui a etapa.",
      ],
    ],
    "Regras de negócio": [
      [
        "Regras vigentes",
        f.rules.map((r, i) => i + 1 + ". **RN-0" + (i + 1) + "** — " + r).join("\n"),
      ],
      [
        "Exceções",
        "Não há exceção aprovada. Um pedido de exceção segue pela central de aprovações com justificativa.",
      ],
    ],
    Arquitetura: [
      ["Componentes", table(["Componente", "Responsabilidade"], f.parts)],
      ["Fluxo", "```text\n" + f.parts.map((x) => x[0]).join(" -> ") + "\n```"],
      ["Decisão relacionada", decision],
      ["Riscos técnicos", risks],
    ],
    "Design system": [
      [
        "Princípios",
        list([
          "Mostrar o estado junto do objeto",
          "Nunca depender só de cor",
          "Ação destrutiva pede confirmação",
        ]),
      ],
      ["Telas prioritárias", list(f.scope)],
    ],
    Pesquisa: [
      ["Pergunta", "Qual causa explica o problema: " + f.problem + "?"],
      ["Observações", f.lesson],
      ["Limites", "Amostra pequena e fictícia; não sustenta generalização."],
    ],
    "Especificações técnicas": [
      ["Contratos", table(["Módulo", "Entrega"], f.parts)],
      [
        "Exemplo de registro",
        '```json\n{"id": "' + p + '-reg-001", "revisao": 3, "origem": "demo"}\n```',
      ],
    ],
    Auditorias: [
      ["Escopo auditado", "Etapa **" + focus + "** e requisitos associados."],
      ["Parecer", "Ressalvas. A execução avançou, mas há critério sem evidência verificada."],
      [
        "Achados",
        table(
          ["#", "Achado", "Severidade"],
          [
            ["A1", firstRisk[0], "Alta"],
            ["A2", "Questão aberta: " + f.open[0], "Média"],
            ["A3", f.tests[2][0] + " sem execução", "Alta"],
          ],
        ),
      ],
      ["Recomendação", "Anexar evidência verificada antes do aceite da etapa."],
    ],
    "Backlog de validação": [
      [
        "Itens",
        table(
          ["Validação", "Situação"],
          f.tests.map(([t, r]) => [t, r === "Aprovado" ? "Concluída" : "Pendente"]),
        ),
      ],
      ["Ordem sugerida", "Primeiro o que bloqueia o aceite de " + focus + "."],
    ],
    Decisões: [
      ["Decisão em destaque", decision],
      ["Contexto", context],
      ["Alternativa descartada", f.dropped],
      ["Consequência", "A entrega seguinte passa a exigir revisão registrada."],
    ],
    "Testes e evidências": [
      ["Resultados (fictícios)", table(["Cenário", "Resultado"], f.tests)],
      ["Leitura", "Um cenário não executado não conta como aprovado."],
    ],
    Changelog: [
      ["1.2", list(["Critérios de aceite detalhados", "Risco principal revisto"])],
      ["1.1", list(["Escopo inicial publicado"])],
    ],
    "Handoff entre agentes": [
      ["Objetivo", "Continuar a etapa **" + focus + "**."],
      ["Estado", context],
      ["Cuidados", list(f.rules.slice(0, 2))],
      ["Pendências", list(f.open)],
      ["Próximo passo", "Executar “" + f.tests[2][0] + "” e anexar a evidência."],
    ],
    "Entrevistas e levantamentos de requisitos": [
      ["Formato", "Entrevista fictícia com representantes de " + f.audience + "."],
      ["Rodada 01", qa],
      ["Síntese", context],
    ],
    "Perguntas e respostas": [["Perguntas respondidas", qa]],
    "Hipóteses descartadas": [
      ["Hipótese", f.dropped],
      ["Por que preservar", "Evita que a alternativa volte sem fato novo."],
    ],
    "Questões abertas": [
      ["Em aberto", list(f.open)],
      ["Responsável", "Decisão humana; agentes podem apenas propor."],
    ],
    "Mudanças de escopo": [
      ["Escopo atual", list(f.scope)],
      ["Excluído", list(f.out)],
      ["Regra", "Mudança de escopo exige aprovação e não altera atividades automaticamente."],
    ],
    Retrospectivas: [
      [
        "O que funcionou",
        list(["Critérios escritos antes da execução", "Revisão separada da execução"]),
      ],
      ["O que ajustar", f.lesson],
    ],
    "Relatórios de progresso": [
      ["Resumo", context],
      ["Atenção", list(f.risks.map((r) => r[0]))],
    ],
    "Documentação de integrações": [
      [
        "Fontes",
        table(
          ["Fonte", "Papel", "Modo"],
          [
            ["GitHub", "Estado operacional", "Simulado"],
            ["Notion", "Documentação", "Simulado"],
          ],
        ),
      ],
      ["Observação", "Este documento descreve a demonstração. Nenhuma conexão real é implicada."],
    ],
    "Registros de experimentos": [
      ["Experimento", f.tests[0][0]],
      ["Resultado (fictício)", f.tests[0][1]],
      ["Condições", "Ambiente demonstrativo."],
    ],
    "Incidentes e lições aprendidas": [
      ["Incidente (fictício)", f.lesson],
      ["Prevenção", firstRisk[1] + "."],
    ],
  };

  const sections = bodies[category];
  if (!sections) throw new Error("Unknown category: " + category);
  return compose(title, sections);
}

export const sheet = (p: ProjectId): Facts => FACTS[p];
