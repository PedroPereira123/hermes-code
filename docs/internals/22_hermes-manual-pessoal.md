# Manual de operação pessoal do Hermes Code

Para quem usa o Hermes Code no próprio computador com Windows. As decisões estão em [empacotamento](./20_hermes-empacotamento.md) e [dados em repouso](./21_hermes-dados-em-repouso.md).

**Dado real continua proibido.** Ele depende da homologação da T6, do ensaio deste manual na máquina que será usada, da aceitação escrita dos riscos residuais e de uma decisão específica. Até lá, use apenas dados inventados.

## Antes de instalar

1. Confirme que o Windows ainda recebe correções de segurança: Configurações, Atualização e Segurança. Sem correções, pare aqui.
2. O aplicativo não tem assinatura digital. Compare o SHA-256 do instalador com o que foi anotado quando ele foi gerado. Se diferir, apague o arquivo:

   ```powershell
   (Get-FileHash .\instalador.exe -Algorithm SHA256).Hash
   ```

   O Windows pode avisar que o editor é desconhecido. Isso é esperado. Não desligue o SmartScreen nem o antivírus.

3. Instale o VeraCrypt somente a partir do endereço oficial e confira a assinatura dele. O ensaio da CI usou a versão 1.26.31.
4. Escolha onde guardar dois segredos **fora deste computador**: a senha do volume e a frase dos backups. Sem a senha do volume, o volume não abre. Sem a frase, os backups não abrem. Ninguém consegue recuperá-las.

O Hermes Code instala ao lado do T3 Code e não lê nem altera a pasta, o perfil ou os atalhos dele.

## Criar o volume

No VeraCrypt, escolha **criar um contêiner de arquivo**. Nunca escolha partição, disco inteiro ou unidade do sistema: isso apaga dados. Se o Windows oferecer formatar uma unidade, recuse.

- Use NTFS e uma letra fixa, por exemplo `V:`.
- Não marque a opção de guardar senhas na memória.
- Reserve espaço de sobra. Um volume cheio impede gravações e backups.

## Primeira abertura protegida

Com o volume aberto, no PowerShell:

```powershell
$frase = Read-Host "Frase dos backups" -AsSecureString
$env:HERMES_BACKUP_PASSPHRASE = [Net.NetworkCredential]::new("", $frase).Password
$env:HERMES_CODE_PROTECTED = "1"
$env:HERMES_CODE_HOME = "V:\Hermes"
Start-Process (Get-ChildItem "$env:LOCALAPPDATA\Programs" -Recurse -Depth 1 -Filter "Hermes Code.exe").FullName
Remove-Item Env:HERMES_BACKUP_PASSPHRASE
```

- A frase precisa de pelo menos 16 caracteres, 8 deles diferentes, sem repetição nem sequência. Prefira cinco ou mais palavras sorteadas.
- Não digite a frase dentro de um comando, porque o PowerShell guarda o histórico. Não a salve nas variáveis de ambiente do Windows: o aplicativo recusa abrir se a encontrar lá.
- O aplicativo guarda a identidade do volume em `.hermes-code-volume.json`, na pasta do usuário, sem segredo. Daí em diante ele só abre com esse mesmo volume. `HERMES_CODE_PROTECTED` e `HERMES_CODE_HOME` deixam de ser necessários. **A frase é pedida pelo procedimento a cada abertura**; sem ela, o aplicativo abre, mas recusa criar e restaurar backups.

**Confirme a frase logo no primeiro dia.** Um erro de digitação na primeira vez não pode ser detectado. Crie um backup, feche o aplicativo, digite a frase de novo e crie outro. Se a segunda digitação for diferente da primeira, o aplicativo recusa.

## Uso diário

1. Abra o volume, depois o aplicativo com a frase.
2. Trabalhe. Aprovações são sempre feitas por você, na tela.
3. Feche o aplicativo e depois **desmonte** o volume. Fechar a janela do VeraCrypt não desmonta. Com o volume aberto, qualquer programa da sua conta lê os dados. Não monte outro disco na mesma letra enquanto o aplicativo estiver aberto.

Desmonte também antes de deixar o computador sozinho. A suspensão e a hibernação podem gravar a memória no disco, fora do volume.

## Cópias

O aplicativo faz backup cifrado dentro do próprio volume. Isso não protege contra a perda do disco. Uma vez por semana, com o aplicativo fechado e o volume desmontado, copie o arquivo do contêiner para outro disco. Guarde também uma cópia da pasta `V:\Hermes\userdata\hermes-backups`: o conteúdo dos backups já está cifrado pela frase. Os arquivos `.manifest.json` são legíveis: mostram o identificador do projeto, a linhagem, a revisão, a data e as contagens, sem títulos nem textos.

Uma cópia nunca restaurada não é uma garantia. Faça o ensaio abaixo.

## Quando algo dá errado

| O que aparece                                  | O que fazer                                                                                                                                                                                                                                                      |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| O volume não está aberto                       | Abra-o no VeraCrypt com a letra de sempre. O aplicativo não usa outra pasta no lugar.                                                                                                                                                                            |
| Este não é o volume dos dados                  | Outro disco está com a letra. Desmonte-o e abra o volume certo.                                                                                                                                                                                                  |
| A pasta não está em um volume VeraCrypt aberto | A letra aponta para um disco comum. Não copie os dados para lá.                                                                                                                                                                                                  |
| A recusa acima, com o volume aberto            | Um elo dentro da pasta de dados leva a outro lugar. O Antigravity cria elos assim para a pasta `.gemini` do usuário, em `userdata\providers\antigravity`. Não use o Antigravity no modo protegido. Para voltar a abrir, apague esses elos, não o conteúdo deles. |
| O Windows guarda a frase                       | Remova `HERMES_BACKUP_PASSPHRASE` das variáveis do Windows e **troque a frase**.                                                                                                                                                                                 |
| Aprovar responde que não está disponível       | Uma conversa vinculada ao projeto usa acesso total. Reduza o acesso dela ou remova o vínculo.                                                                                                                                                                    |
| A frase mudou                                  | Digite a mesma frase dos backups anteriores. Não apague `passphrase.check`.                                                                                                                                                                                      |
| O volume sumiu com o aplicativo aberto         | Feche o aplicativo, abra o volume e comece de novo.                                                                                                                                                                                                              |

**Recuperar um backup.** Feche o aplicativo e abra o volume. O comando precisa do código-fonte da mesma versão e do Node indicado em `engines` no `package.json` dela:

```powershell
$frase = Read-Host "Frase dos backups" -AsSecureString
$env:HERMES_BACKUP_PASSPHRASE = [Net.NetworkCredential]::new("", $frase).Password
node scripts/hermes/t6-recover.ts list --home V:\Hermes
node scripts/hermes/t6-recover.ts restore --home V:\Hermes --backup <identificador da lista>
Remove-Item Env:HERMES_BACKUP_PASSPHRASE
```

O estado substituído fica guardado, cifrado, e aparece em `copies` na lista. A cópia pode ter dois arquivos, e o segundo termina em `-wal.enc`. Guarde os dois juntos e não mude os nomes: sem o segundo arquivo certo, a cópia é recusada. Para voltar a ele, ou à versão anterior do aplicativo depois de uma migração, use `return --home V:\Hermes --copy <nome>`.

**Volume perdido.** Se houver cópia do contêiner, abra a cópia com a mesma letra. Se só houver os backups:

1. Crie um volume novo e abra-o com a letra de sempre.
2. Apague `.hermes-code-volume.json` da pasta do usuário. Só faça isso quando o volume antigo estiver mesmo perdido.
3. Crie `V:\Hermes` com um arquivo vazio chamado `.hermes-code-home` e copie os backups para `V:\Hermes\userdata\hermes-backups`.
4. Restaure como acima e abra pela sequência da primeira abertura protegida.

**Senha ou frase perdida.** Não há recuperação. Sem a senha do volume restam os backups e a frase. Sem a frase resta o volume. Sem as duas, os dados se foram.

**Trocar a frase.** Não há troca automática. Mova os backups antigos, junto com `passphrase.check`, para outra pasta do volume, anote que eles pedem a frase antiga e crie um backup novo.

## Ensaio obrigatório nesta máquina

A CI prova o mecanismo em um Windows descartável, não neste computador. Faça com dados inventados e anote data e resultado, sem anotar segredos:

- [ ] Criar um projeto fictício e um backup; reiniciar o aplicativo e digitar a frase de novo.
- [ ] Desmontar o volume e confirmar que o aplicativo não abre.
- [ ] Reiniciar o computador, abrir o volume e conferir o projeto.
- [ ] Abrir a cópia do contêiner no lugar do original e conferir o projeto.
- [ ] Restaurar um backup em um volume novo.
- [ ] Buscar a senha e a frase guardadas fora do computador e abrir tudo só com elas.

Enquanto a lista não estiver completa, o critério T6-A8 continua `NOT_RUN` para esta máquina.

## O que fica de fora da proteção

**Segredos em textos.** O briefing oculta formatos conhecidos de credencial: tokens de serviços, `senha:` e `password=` com o valor ou a frase entre aspas, retas ou curvas, blocos `@'…'@` do PowerShell e `|` do YAML, a senha escrita direto em um comando comum (`set`, `setx`, `Set-Item Env:`, `--password`, `--token`, `ConvertTo-SecureString`, VeraCrypt, curl) ou enviada por `|` a `ConvertTo-SecureString` e a `Set-Item Env:`, chaves privadas, a frase dos backups. Em um nome em maiúsculas, como o de uma variável de ambiente, e em uma opção contam também `TOKEN`, `SECRET`, `API_KEY`, `SECRET_KEY`, `PRIVATE_KEY` e `ACCESS_KEY`. Entre o nome e o sinal cabem até quatro palavras, como em `Senha do cofre: "…"`, e o nome pode estar em negrito ou itálico (`**Senha:** …`). Quando não dá para saber onde o valor termina, ele oculta até o fim da linha.

O detector é uma segunda conferência, não uma garantia. Ele compara o texto com formas conhecidas e não interpreta a linguagem de cada shell. Estão cobertas por teste as formas acima, escritas como se costuma escrever: o comando em uma ou mais linhas, as opções em qualquer ordem, comentários entre os argumentos, aspas trocadas por um editor e o mesmo texto dentro de JSON. Uma combinação incomum de escapes, comentários, aspas misturadas ou emendadas e tabulações escritas como `\t` pode passar, inteira ou em parte. Dentro de um texto JSON, ele também pode ocultar as opções que vêm depois da senha. Em uma lista, o item que vem depois de um texto terminado em `--password` é lido como a senha, como em `["--password", "…"]`.

A lista não é completa. Ele **não** reconhece uma senha contada em uma frase ("a senha do banco é…", mesmo com aspas), um valor entre etiquetas (`<senha>…</senha>`), um valor longe do nome ou antes dele, um valor separado do nome por outra coisa que não `:` ou `=` (outra célula de uma tabela, `→`, `-`, uma tabulação), um valor sem aspas na linha de baixo do nome ou depois de `=>`, um nome de chave em minúsculas seguido de outras palavras (`Token do projeto: …`), um nome em que "senha" não vem no fim, salvo em maiúsculas (`senhaMestra`, `senha_do_banco`), outros nomes (`pass`, `pwd`, "frase"), um nome que fala de uma medida (`TOKEN_COUNT`), uma frase em um nome que fala de um aviso (`INVALID_TOKEN`, `TOKEN_LABEL`), um valor dividido (`"…" + "…"`) ou emendado no shell (`"ana:"'…'`, `$'…'`), outros comandos ou apelidos deles (`net use`, `sshpass`, `mysql -p…`, `si`, `New-Item Env: -Name SENHA`, `ENV SENHA …` de um Dockerfile, `#define SENHA …`, `dotnet user-secrets set`, `aws configure set`, `gh secret set SENHA --body …`, `vercel env add SENHA …`), os argumentos em lista (`Start-Process -ArgumentList`), uma senha enviada por `|` a qualquer outro comando, outras opções dos comandos citados (`--oauth2-bearer`, `/protectionpassword`), uma senha dentro de uma expressão (`$("…")`, `-Password ("…")`) ou passada a uma função (`setPassword("…")`), um valor cuja aspa abre no fim da linha e nunca fecha, o que a tabela abaixo mostra como visível, uma chave solta sem nome antes, os itens de uma lista (`API_KEYS = ["…", "…"]`), embora o primeiro possa sumir, um valor que começa como espaço reservado (`$`, `<`, `[` ou `{`), a parte de uma frase entre aspas que vem depois de uma linha em branco, nem dados pessoais como CPF, e-mail e telefone.

| Antes do valor                                                        | Só letras, sem aspas | Com algarismo, sem aspas | Uma palavra entre aspas | Uma frase entre aspas                                 |
| --------------------------------------------------------------------- | -------------------- | ------------------------ | ----------------------- | ----------------------------------------------------- |
| Nome em maiúsculas e `=`: `SENHA=`, `export API_KEY=`, `$env:TOKEN =` | oculta               | oculta                   | oculta                  | oculta                                                |
| Nome em maiúsculas e `:`, como em `SENHA:` e `API_KEY:`               | **visível**          | oculta                   | oculta                  | oculta                                                |
| `senha`, `password`, `Senha` e afins, com `:` ou `=`                  | **visível**          | oculta                   | oculta                  | oculta, salvo se parece instrução ("Digite a senha…") |
| `token`, `secret`, `api_key`, `Token` e afins, com `:` ou `=`         | **visível**          | oculta                   | oculta                  | **visível**                                           |
| Opção: `--password`, `--token`, `--api-key`                           | **visível**          | oculta                   | oculta                  | oculta                                                |
| Comando: `set`, `setx`, `Set-Item Env:`                               | oculta               | oculta                   | oculta                  | oculta                                                |

Com menos de 8 caracteres, o valor fica visível depois de um nome com `:` ou `=`. Em uma opção ou em `set`, só some se estiver entre aspas. Em `setx` e `Set-Item Env:`, some sempre. Em um JSON que possa ser lido, o tamanho é o do valor sem os escapes. Em um texto entre aspas no meio de código, uma barra escrita como `\\` conta como duas, e um valor de 7 caracteres pode sumir. Nesse mesmo caso, e também depois de um texto entre aspas na mesma linha, um valor que só chega a 8 caracteres com as barras do fim, seguido de uma aspa, pode ficar visível. Um nome escrito com códigos, como `SENH\u0041=`, não é reconhecido. Uma data ou um endereço depois de um nome com mais palavras (`A senha vence em: 28/12/2026`) fica visível. O nome de uma variável em maiúsculas depois de um nome que termina em `_ENV:`, `_ENV_VAR:` ou `_ENV_NAME:` (`TOKEN_ENV: MCP_2_BEARER`) também. Uma frase com espaços e sem aspas também, exceto em `set` e `Set-Item Env:`. Quando a quebra de linha está escrita como `\n`, essas duas exceções só valem dentro de um JSON que possa ser lido. Em um JSON cortado ou mal formado e em um texto entre aspas no meio de código, o valor pode sumir junto com a palavra seguinte. Uma chave privada sem a linha `END` some junto com todo o texto que vem depois dela, mesmo dentro de um JSON.

Quando uma aspa vem logo antes do nome, como em `docker run -e "SENHA=…"` ou em um texto JSON que começa por `SENHA=`, o valor some mesmo curto, só de letras ou com espaços. Isso vale para nomes em maiúsculas com `=`, para `senha=` e `password=` e para `--password=`. Em `password=` no começo da linha ou depois de `;`, como em uma string de conexão, o valor entre aspas também some com qualquer tamanho. Um teste confere cada linha da tabela e estes casos, em texto direto e dentro de JSON.

Por isso, não cole comandos com senhas reais em um projeto, e leia o texto inteiro antes de aprovar.

**Outros canais.** A aprovação vale para o texto enviado pelo Hermes. Colar à mão, anexar um arquivo, o terminal e as ferramentas dos agentes não passam por ela.

**Histórico.** Eventos podem conter nomes de pastas e não são apagados com o projeto. Não ponha segredos nem nomes de clientes em títulos, caminhos ou identificadores.

**Fontes externas.** As pastas acima da raiz configurada são consideradas confiáveis. A leitura só aceita cofres marcados como sintéticos.

**Acesso remoto.** O painel Hermes só responde na janela do próprio aplicativo. Navegadores e celulares pareados são recusados, e o acesso pela rede fica desligado.

**Navegador interno.** Ele não alcança o painel de aprovação. Gravações e respostas a diálogos de página, inclusive de autenticação, estão indisponíveis.

**A conta do Windows.** Um programa mal-intencionado na mesma conta, com o volume aberto, lê os dados e a memória. O arquivo de paginação, a hibernação e os relatórios de falha do Windows também ficam fora do volume.

**Dados de antes do modo protegido.** O que já estava em `.hermes-code`, na pasta do usuário, não é convertido nem apagado.

## Atualizar e remover

Não há atualização automática. Antes de instalar uma versão nova, crie um backup e copie o contêiner. Uma versão antiga recusa um banco mais novo; use a cópia `return` para voltar.

A remoção pelo Windows retira o programa e o protocolo próprio. O volume e `.hermes-code` ficam, porque são seus dados.
