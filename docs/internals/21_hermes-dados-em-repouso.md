# Proposta de proteção dos dados do Hermes Code

T6-0, 27/12/2026. T6-D3 permite avaliar primeiro VeraCrypt. A escolha permanece condicional. DA-05, T6-A7 e T6-A8 pendentes. O ADR-V05-005 condiciona a consolidação da tecnologia e do mecanismo de credencial ao ensaio de portabilidade D09 em duas máquinas. T6-D7 adia esse ensaio. Registrar separadamente a avaliação técnica nesta instalação e a decisão futura de consolidação. Não declarar D09 cumprido, alterar o standalone ou liberar dados reais.

## Fronteira e alternativas

O volume fechado protege o conteúdo em repouso. Com o volume aberto, processos da mesma conta podem acessar arquivos. O desenho preserva a instalação local individual de ADR-HC-002. Backup cifrado sozinho deixa o banco vivo e o WAL descobertos. Trocar o mecanismo SQLite exigiria rever dependências, compatibilidade e recuperação. Avaliar primeiro um volume de arquivo isolado, sem tocar partições, com a criptografia de backup já existente como camada independente.

A [documentação do VeraCrypt](https://veracrypt.io/en/FAQ.html) descreve software livre e gratuito. A [montagem](https://veracrypt.io/en/Main%20Program%20Window.html) envolve driver e pode usar cache de senhas. Fechar a janela não desmonta o volume. O [modelo de segurança](https://veracrypt.io/en/Security%20Model.html) delimita o alcance. Confirmar versão, procedência, assinatura do driver, compatibilidade e recuperação na máquina-alvo antes de instalar. Não aceitar prompts de formatação. O operador controla instalação, frase e destino separado da recuperação.

## Propriedades para implementar e ensaiar

- Antes de abrir o estado, verificar a montagem e a identidade do volume esperado e a resolução final dos diretórios. Letra de unidade, pasta gravável e arquivo marcador isolado não comprovam cifragem. Recusar ausência, volume errado, caminho redirecionado, desmontagem ou prova indisponível. Nunca cair em destino comum.
- Confinar banco, WAL, SHM, journals, temporários, exportações intermediárias e cópias anteriores à restauração. Inventariar configurações, cache, diagnóstico e logs de cada processo. Tratar paginação, hibernação e dumps do sistema como limites separados. Não prometer ausência de resíduos sem medição.
- No modo protegido recusar frase ausente, vazia ou fraca antes de criar saída. Não passar frase por linha de comando, variável persistida, telemetria ou log. Manter formato autenticado e compatibilidade histórica. Reservar a cópia anterior cifrada antes de substituir o banco parado. Preservar a última cópia válida em qualquer erro.
- Usar dados sintéticos e segredo efêmero no ensaio. Varrer logs, eventos, banco, backups e ambiente persistido em busca da frase sintética. Registrar só resultados, sem o valor procurado. Ensaiar frase errada, perda simulada, recuperação por cópia externa sob custódia humana, backup adulterado, interrupção entre fases e reinicialização. Falta de frase e de cópia recuperável pode impedir a recuperação definitivamente.
- Confirmar gravação real no volume, pesquisar marcadores fora dele e no contêiner desmontado, incluindo diretórios temporários e arquivos residuais. Usar controle positivo. Reabrir e conferir integridade, histórico, linhagem e reconciliação idempotente. Sem prova física, A8 permanece NOT_RUN.

## Portabilidade e retorno

A exportação por projeto reduziria a exposição de projetos alheios, mas exigiria preservar dependências, referências compartilhadas, decisões e proveniência. Backup integral não oferece esse recorte. Não implementar exportação parcial nem importador nesta etapa.

Para voltar ao standalone, suspender escrita no fork e conferir a última cópia íntegra do próprio standalone em ambiente isolado. Manter o arquivo do fork e sua linhagem separados. Não abrir o banco do fork no standalone, converter estados ou transferir aprovações. Inventariar divergências sem copiar conteúdo sensível. Se não houver cópia compatível, manter a operação suspensa e levar a decisão ao responsável. Qualquer transição efetiva depende de autorização, ensaio de restauração e conferência humana. O rollback para a versão anterior do fork usa o backup dela, antes da migração. Ambos os ensaios estão pendentes.
