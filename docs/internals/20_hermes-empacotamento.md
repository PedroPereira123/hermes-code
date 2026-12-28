# Hermes Code pessoal no Windows

Decisão de empacotamento da T6-0, 27/12/2026. Escopo autorizado pela T6-D2. Implementada na T6-1 e provada em Windows descartável na CI. O uso está no [manual pessoal](./22_hermes-manual-pessoal.md). Referências na [matriz, seções 4 e 8.1](https://github.com/PedroPereira123/Projeto-Hermes/blob/474d8f9b9d11468fbf990dcce1ca86c909653916/docs/evidence/t6/t6-readiness-and-acceptance-matrix.md) e no [modelo de ameaças](https://github.com/PedroPereira123/Projeto-Hermes/blob/474d8f9b9d11468fbf990dcce1ca86c909653916/docs/evidence/t6/t6-threat-model.md).

## Decisão e alternativas

Manter o build Electron do fork. Usar nome Hermes Code, ícones próprios, aviso visível de produto não oficial, licença MIT e atribuições. Separar o identificador do instalador, executável, atalhos, protocolo, identidade de janela, diretórios, cache e trava de instância. Desativar atualizações e o canal oficial inclusive em acionamento manual. Não registrar o protocolo oficial. Usar o esquema próprio apenas nos fluxos permitidos. Pareamento remoto continua desabilitado.

A instalação por cima do T3 comprometeria a coexistência. Um certificado comercial excede o orçamento e a distribuição está proibida. Gerar SHA-256 do instalador na CI e repetir antes de instalar na mesma execução. Não publicar o binário. Instalar no próprio runner. Para um futuro ensaio pessoal, gerar em ambiente descartável sob controle local a partir do SHA verificado, conferir e registrar o hash dessa compilação antes de usá-la. Não presumir equivalência binária entre builds. Se isso não for viável, solicitar decisão de transporte privado antes de transferir qualquer instalador. O hash permite detectar divergência dos bytes em relação à referência confiável. Sem assinatura não há validação da identidade do editor pelo Windows. Pode haver avisos de editor desconhecido ou SmartScreen. Não desativar proteções. Pedro aceitou por escrito RR-04 em 27/12/2026 nessas condições. A13 ainda exige verificar o SHA-256 do instalador. Instalar e abrir exclusivamente em runner ou perfil de sistema descartável.

## Contrato de isolamento

1. Resolver os caminhos antes do primeiro acesso, incluindo cache de compilação, processos auxiliares e aquisição da trava. Não sondar nem importar perfis antigos. Ignorar herança de configuração oficial como fonte de identidade. Recusar sobreposição ou destino ambíguo antes de criar arquivos, com aviso sem caminho privado. Considerar caminhos relativos, diferença de caixa, aliases, links e junções. Falha ao validar deve encerrar a abertura.
2. Manter separados estado, configurações, registro de ambientes, logs, artefatos do navegador, dados Chromium, armazenamento local e credenciais. Evitar anexar a servidor existente. Usar loopback e provar, com ocupante sintético da porta, que a resposta vem do processo lançado pelo Hermes.
3. Registrar somente o protocolo próprio. A entrada externa é dado não confiável. Não concede acesso ao preload, IPC, credencial ou aprovação. Não carregar origem não confiável na janela privilegiada. Testar a barreira BY-11 inclusive em janela nova e redirecionamento, a exceção PDF assinada e a aprovação manual em separado.
4. Em runner Windows descartável, criar sentinelas sintéticas em cada local oficial antes de instalar. Monitorar leituras e gravações da árvore de processos desde o instalador até a remoção. Incluir controle positivo de leitura e comparação de hashes. Perda da coleta invalida a prova. Ensaiar primeiro início limpo, conflito, falha, reinício, painel, URLs, atualização, remoção e nova abertura do ocupante sintético. Revalidar BY-05 e BY-07. Reter SHA-256, contagens e resultados sanitizados.

## Como ficou

- [HermesProfile](../../apps/desktop/src/app/HermesProfile.ts) escolhe e confere a pasta antes do primeiro acesso ao disco. A pasta tem um arquivo marcador. Uma pasta oficial, em uso ou redirecionada é recusada sem criar nada.
- O instalador do pacote e o do T3 Code têm identificadores, pastas e protocolos diferentes. A remoção não apaga a pasta de dados.
- **Só a janela local usa o Hermes.** No pacote, `authorize.ts` recusa toda sessão que não seja a da própria janela, inclusive navegador ou celular pareado, e a opção de acesso pela rede é recusada (ADR-HC-002, item 10).
- **O navegador interno tem duas barreiras.** O servidor recusa endereços do plano de controle ([previewOriginGuard](../../apps/server/src/hermes/previewOriginGuard.ts)). Uma janela aberta por uma página é do Electron e não passa pelo servidor, por isso [HermesRestrictions](../../apps/desktop/src/app/HermesRestrictions.ts) repete a mesma regra em cada requisição da sessão do navegador, inclusive nas sessões com túnel. Um nome público pode resolver para esta máquina, por isso a porta do servidor é recusada com qualquer nome. Só as portas 80 e 443 continuam decididas pelo endereço. A primeira execução do pacote instalado encontrou essa falha. Não retire uma barreira por causa da outra.
- Gravação e resposta a diálogos são recusadas em `ServerBrowser.ts` no pacote, também para a pessoa que assiste, por autorização excepcional registrada no checkpoint da T6. O T3 Code original não muda. Correções equivalentes do upstream foram adiadas.
- A prova instala o pacote ao lado de um T3 Code sintético, audita leituras e gravações com controle positivo, ataca pelo próprio navegador e remove. O roteiro é [t6-packaged-app.ts](../../scripts/hermes/t6-packaged-app.ts) e só roda em máquina descartável do GitHub.

Limites conhecidos: a barra lateral ainda mostra o nome "T3 Code", pois o arquivo está fora do escopo autorizado. Ambientes remotos e SSH de saída do T3 Code continuam existindo e não fazem parte do Hermes.

## Ordem de trabalho

T6-1 controla desktop, scripts de build e interface. T6-2 controla persistência e backup. Há interseção no arranque do servidor, no destino dos dados e em testes de falha. Serializar mudanças nesses pontos. T6-3 depende da prova de T6-2. A matriz mantém T6-4 e T6-5 fechadas até as respectivas dependências.

Em falha, bloquear o artefato e descartar o runner. A baseline homologada permanece intacta. Nunca apontar o aplicativo anterior ao banco de uma versão posterior.
