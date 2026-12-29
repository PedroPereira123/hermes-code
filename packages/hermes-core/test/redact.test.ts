import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import { BRIEFING_MAX_CHARS } from "../src/briefing.ts";
import { MARK, findResidualSecrets, redact } from "../src/redact.ts";

// Every value is synthetic. The parts are joined here so that no scanner takes one for a leak.
const MIXED = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0";
const HEX = "0123456789abcdef";
const join = (...parts: ReadonlyArray<string>): string => parts.join("");

/** T6, BY-10: the formats that the detector of T5 let through. */
const LONG = "nota ".repeat(100);

describe("secret patterns added in T6", () => {
  const phrase = "seis lagartos cruzam a ponte";
  const CAUGHT: ReadonlyArray<[name: string, text: string, kept: string]> = [
    [
      "backup passphrase in PowerShell",
      `$env:HERMES_BACKUP_PASSPHRASE = '${phrase}'; hermes`,
      `$env:HERMES_BACKUP_PASSPHRASE = '${MARK}'; hermes`,
    ],
    [
      "backup passphrase in a shell",
      `HERMES_BACKUP_PASSPHRASE="${phrase}"`,
      `HERMES_BACKUP_PASSPHRASE="${MARK}"`,
    ],
    [
      "backup passphrase without spaces",
      "HERMES_BACKUP_PASSPHRASE=seis-lagartos",
      `HERMES_BACKUP_PASSPHRASE=${MARK}`,
    ],
    [
      "backup passphrase in JSON",
      `{"HERMES_BACKUP_PASSPHRASE":"${phrase}"}`,
      `{"HERMES_BACKUP_PASSPHRASE":"${MARK}"}`,
    ],
    ["quoted phrase", `senha: "${phrase}"`, `senha: "${MARK}"`],
    ["quoted phrase with a digit", `Password="${phrase} 47"`, `Password="${MARK}"`],
    ["quoted phrase in JSON", `{"db_password":"${phrase}"}`, `{"db_password":"${MARK}"}`],
    [
      "quoted phrase in escaped JSON",
      String.raw`{\"passphrase\":\"${phrase}\"}`,
      String.raw`{\"passphrase\":\"${MARK}\"}`,
    ],
    ["quoted phrase with an apostrophe", `passwd = "copo d'água no sol"`, `passwd = "${MARK}"`],
    ["senha", "senha: Abacaxi#2026!", `senha: ${MARK}`],
    ["quoted senha", 'Senha = "Abacaxi#2026!"', `Senha = "${MARK}"`],
    [
      "volume password",
      "veracrypt.exe /volume x.hc /password Abacaxi#2026! /quit",
      `veracrypt.exe /volume x.hc /password ${MARK} /quit`,
    ],
    [
      "quoted volume password",
      `"C:\\Programs\\VeraCrypt.exe" /v d:\\x.hc /p "${phrase}" /q`,
      `"C:\\Programs\\VeraCrypt.exe" /v d:\\x.hc /p "${MARK}" /q`,
    ],
    ["curl user", "curl -s -u ana:Abc#26 https://x.test", `curl -s -u ana:${MARK} https://x.test`],
    ["connection string", "Server=db;Uid=sa;Pwd=Abc#26;", `Server=db;Uid=sa;Pwd=${MARK};`],
    ["storage key", join("Account", "Key=", MIXED, MIXED, "==;"), `AccountKey=${MARK};`],
    [
      "signed address",
      `https://x.test/c?sv=2024&sig=${MIXED}%3D&se=1`,
      `https://x.test/c?sv=2024&sig=${MARK}&se=1`,
    ],
    [
      "ticket of the T3 connection",
      `ws://127.0.0.1:3773/ws?wsTicket=${MIXED}`,
      `ws://127.0.0.1:3773/ws?wsTicket=${MARK}`,
    ],
    [
      "Slack webhook",
      join("https://hooks.slack", ".com/services/T00000000/B00000000/", MIXED),
      join("https://hooks.slack", `.com/services/${MARK}`),
    ],
    [
      "Discord webhook",
      join("https://discord", ".com/api/webhooks/123456789012345678/", MIXED, MIXED),
      join("https://discord", `.com/api/webhooks/123456789012345678/${MARK}`),
    ],
    [
      "PuTTY key",
      `Private-Lines: 2\r\n${MIXED}\r\n${MIXED}=\r\nPrivate-MAC: x`,
      `Private-Lines: 2\r\n${MARK}Private-MAC: x`,
    ],
    [
      "PuTTY key right before a word",
      `Private-Lines: 1\n${MIXED}\nResumo\n`,
      `Private-Lines: 1\n${MARK}Resumo\n`,
    ],
    ["GitLab", `a ${join("gl", "pat-", MIXED.slice(0, 20))} b`, `a ${MARK} b`],
    ["Hugging Face", `a ${join("h", "f_", MIXED.slice(0, 34))} b`, `a ${MARK} b`],
    ["DigitalOcean", `a ${join("do", "p_v1_", HEX.repeat(4))} b`, `a ${MARK} b`],
    ["Groq", `a ${join("gs", "k_", MIXED)} b`, `a ${MARK} b`],
    ["xAI", `a ${join("xa", "i-", MIXED, MIXED)} b`, `a ${MARK} b`],
    ["Supabase", `a ${join("sb", "p_", HEX.repeat(3).slice(0, 40))} b`, `a ${MARK} b`],
    ["Google access", `a ${join("ya", "29.", MIXED)} b`, `a ${MARK} b`],
    ["Google refresh", `a ${join("1/", "/0", MIXED)} b`, `a ${MARK} b`],
    ["Google client", `a ${join("GOC", "SPX-", MIXED.slice(0, 28))} b`, `a ${MARK} b`],
    [
      "temporary AWS key",
      `a ${join("AS", "IA", MIXED.slice(0, 16).toUpperCase())} b`,
      `a ${MARK} b`,
    ],
    ["SendGrid", `a ${join("S", "G.", MIXED.slice(0, 22), ".", MIXED, "abc")} b`, `a ${MARK} b`],
    ["a phrase with a longer word", 'senha: "cedro fraseiro céu laranja"', `senha: "${MARK}"`],
    ["a phrase that names itself", 'senha: "minha senha azul forte"', `senha: "${MARK}"`],
    ["an instruction for another word", 'senha: "Digite fraseiro céu azul"', `senha: "${MARK}"`],
    [
      "a phrase before a word that asks",
      "senha: 'DIGITE vento brando setembro'; SENHA anotada",
      `senha: '${MARK}'; SENHA anotada`,
    ],
    [
      "a phrase before two quotes and a word that asks",
      `senha: "Digite vento brando"" senha "`,
      `senha: "${MARK}"`,
    ],
    [
      "a phrase in graves before a word that asks",
      "senha: `type vento 'brando' setembro`, the password",
      `senha: \`${MARK}\`, the password`,
    ],
    ["a phrase after a space", 'senha: " vento brando azul"', `senha: "${MARK}"`],
    [
      "a phrase with a backslash",
      String.raw`HERMES_BACKUP_PASSPHRASE="vento\brando azul claro"`,
      `HERMES_BACKUP_PASSPHRASE="${MARK}"`,
    ],
    [
      "a phrase that ends in a backslash",
      String.raw`senha: "vento brando azul\"`,
      `senha: "${MARK}"`,
    ],
    ["a very long phrase", `senha: "${"vento ".repeat(100)}"`, `senha: "${MARK}"`],
    ["one long word and a space", `senha: "${"vento".repeat(60)} a"`, `senha: "${MARK}"`],
    [
      "a phrase with its quote escaped",
      String.raw`senha: "vento \"brando\" azul", nome: "Ana Lima"`,
      `senha: "${MARK}", nome: "Ana Lima"`,
    ],
    [
      "a phrase with its quote doubled",
      "$senha = 'copo d''água no sol'; dir 'c d'",
      `$senha = '${MARK}'; dir 'c d'`,
    ],
    [
      "a phrase with its quote as a shell writes it",
      String.raw`PASSWORD='copo d'\''água no sol' make`,
      `PASSWORD='${MARK}' make`,
    ],
    [
      "a phrase with its quote as PowerShell writes it",
      '$senha = "vento `"brando`" azul"',
      `$senha = "${MARK}"`,
    ],
    [
      "a phrase with quotes in escaped JSON",
      String.raw`{\"senha\":\"vento \\\"brando\\\" azul\",\"nome\":\"Ana Lima\"}`,
      String.raw`{\"senha\":\"${MARK}\",\"nome\":\"Ana Lima\"}`,
    ],
    [
      "a phrase that ends in a quote",
      String.raw`{"senha":"vento \"brando\"","nome":"Ana Lima"}`,
      `{"senha":"${MARK}","nome":"Ana Lima"}`,
    ],
    [
      "a phrase that ends in two graves",
      '$senha = "vento brando azul``"; $nome = "Ana Lima"',
      `$senha = "${MARK}"; $nome = "Ana Lima"`,
    ],
    [
      "a phrase with doubled quotes in escaped JSON",
      String.raw`{\"senha\":\"vento \"\"brando\"\" azul\",\"nome\":\"Ana Lima\"}`,
      String.raw`{\"senha\":\"${MARK}\",\"nome\":\"Ana Lima\"}`,
    ],
    [
      "a phrase in single quotes inside JSON",
      String.raw`{"linha":"PASSWORD='copo d'\\''água no sol' make"}`,
      `{"linha":"PASSWORD='${MARK}' make"}`,
    ],
    [
      "a phrase cut by the end of the text that holds it",
      String.raw`{"linha":"senha: \"vento brando az","nome":"Ana Lima"}`,
      String.raw`{"linha":"senha: \"${MARK}","nome":"Ana Lima"}`,
    ],
    [
      "a word with its quote escaped",
      String.raw`senha: "vento\"brando47", nome: "Ana Lima"`,
      `senha: "${MARK}", nome: "Ana Lima"`,
    ],
    [
      "a variable with another quote in its value",
      `HERMES_BACKUP_PASSPHRASE='azul47vento"claro"brando' make`,
      `HERMES_BACKUP_PASSPHRASE='${MARK}' make`,
    ],
    [
      "a variable with its quote as a shell writes it",
      String.raw`SENHA='abacaxi47d'\''agua' make`,
      `SENHA='${MARK}' make`,
    ],
    [
      "a phrase that ends in a quote, before a space and a comma",
      String.raw`{"senha":"vento \"brando\"" , "nome":"Ana Lima"}`,
      `{"senha":"${MARK}" , "nome":"Ana Lima"}`,
    ],
    [
      "a volume password that quotes another command",
      `veracrypt /p "vento veracrypt /p 'brando' azul claro" /q`,
      `veracrypt /p "${MARK}" /q`,
    ],
    [
      "a connection password that looks like two",
      'Server=x;Pwd="aa ;Pwd=bcd3 efgh azul claro";Timeout=3',
      `Server=x;Pwd="${MARK}";Timeout=3`,
    ],
    [
      "a user password that quotes another command",
      `curl -u "ana:vento curl -u bia:brando azul claro" https://x.test`,
      `curl -u "ana:${MARK}" https://x.test`,
    ],
    [
      "a phrase on two lines",
      'senha: "vento brando\n  azul claro"\nnome: "Ana Lima"',
      `senha: "${MARK}"\nnome: "Ana Lima"`,
    ],
    [
      "a phrase on two lines of a file from Windows",
      "$senha = 'vento brando\r\nazul claro'\r\n$nome = 'Ana'",
      `$senha = '${MARK}'\r\n$nome = 'Ana'`,
    ],
    [
      "a volume password on two lines",
      'veracrypt /p "vento brando\nazul claro" /q',
      `veracrypt /p "${MARK}" /q`,
    ],
    [
      "a phrase after a line with one quote",
      `medida: 5"\nSENHA='vento 'brando", {azul`,
      `medida: 5"\nSENHA='${MARK}`,
    ],
    ["a phrase that the end of the text cuts", 'senha: "vento brando az', `senha: "${MARK}`],
    [
      "a phrase with single quotes in a line that has others",
      `SENHA='vento 'brando "azul", "mar"`,
      `SENHA='${MARK}`,
    ],
    [
      "a phrase with no last quote before another paragraph",
      'senha: "vento brando az\n\nO "outro" assunto',
      `senha: "${MARK}\n\nO "outro" assunto`,
    ],
    [
      "a phrase whose last quote is escaped, on its own line",
      String.raw`senha: "vento brando azul\"` + '\nnome: "Ana Lima"',
      `senha: "${MARK}"\nnome: "Ana Lima"`,
    ],
    ["a phrase on the line after its name", 'senha:\n  "vento brando azul"', `senha:\n  "${MARK}"`],
    [
      "a phrase in a block of PowerShell",
      "$senha = @'\nvento brando azul\n'@",
      `$senha = @'\n${MARK}\n'@`,
    ],
    [
      "a block of PowerShell with an apostrophe and an empty line",
      "$senha = @'\r\nvento d'agua\r\n\r\ncauda \"clara\"\r\n'@\r\ndir",
      `$senha = @'\r\n${MARK}\r\n'@\r\ndir`,
    ],
    [
      "a phrase on two lines, with an escaped quote in the first",
      String.raw`senha: "vento \"brando azul` + '\nfirme claro"\nnome: "Ana Lima"',
      `senha: "${MARK}"\nnome: "Ana Lima"`,
    ],
    [
      "a phrase on two lines, with an escaped quote at the end of the first",
      String.raw`senha: "vento brando \"` + '\nazul claro"',
      `senha: "${MARK}"`,
    ],
    [
      "a phrase on two lines, with doubled quotes",
      'senha: "vento ""brando\nazul"" claro"',
      `senha: "${MARK}"`,
    ],
    [
      "a cut phrase with an escaped quote",
      String.raw`senha: "vento \"brando azul claro`,
      `senha: "${MARK}`,
    ],
    [
      "a phrase after a value with no last quote",
      'senha: "a\nsenha: "laranja firme violeta"',
      `senha: "a\nsenha: "${MARK}"`,
    ],
    [
      "a phrase in JSON after a line with one quote",
      JSON.stringify({ l: 'senha: “violeta "firme vento”\nsenha: ";azul firme"\nfim' }),
      JSON.stringify({ l: `senha: “${MARK}”\nsenha: "${MARK}"\nfim` }),
    ],
    [
      "a phrase in JSON inside JSON after a line with one quote",
      JSON.stringify(JSON.stringify('senha: “violeta "firme vento”\nsenha: ";azul firme"')),
      JSON.stringify(JSON.stringify(`senha: “${MARK}”\nsenha: "${MARK}"`)),
    ],
    ...[1, 2].map((layers): [string, string, string] => {
      const wrapped = (text: string): string =>
        Array.from({ length: layers }).reduce<string>((inner) => JSON.stringify(inner), text);
      return [
        `a phrase cut by quotes at the end of ${layers + 1} strings`,
        wrapped(JSON.stringify('API_KEY="ventoA47 "brando" azul"')),
        // The quote that closes the value goes with it, and the ones of the strings stay.
        wrapped(JSON.stringify(`API_KEY="${MARK}`)),
      ];
    }),
    ...['API_KEY="ventoA47 "brando" azul"', "SENHA='vento 'brando azul'"].flatMap((line) =>
      ['5"', '"', '5"{"a":"b"}'].map((note): [string, string, string] => {
        const text = (last: string): string => JSON.stringify([note, JSON.stringify(last), "fim"]);
        const hidden = line.replace(/(["']).*/, `$1${MARK}`);
        return [
          `a phrase cut by quotes in two strings after the text ${note}: ${line}`,
          text(line),
          text(hidden),
        ];
      }),
    ),
    // The arguments of a function are not JSON, although each of them is.
    ...((): Array<[string, string, string]> => {
      const text = JSON.stringify;
      const calls: ReadonlyArray<(line: string) => string> = [
        ...[',\n  "fim"', ", 5, 1", ", true, 1", ", {a: 1}"].map(
          (next) => (line: string) => `f(${text(line)}${next})`,
        ),
        (line) => `f(${text(text({ l: line, fim: 1 }, null, 2))}, 1)`,
        (line) => `f(${text(text(text({ l: line, fim: 1 }, null, 2)))}, 1)`,
        (line) => `f(${text(text(text({ l: `5" ${line}`, fim: 1 })))}, 1)`,
        (line) => `f(${text(text(line))}, 1)`,
        (line) => `f(${text(text(text(line)))}, 1)`,
      ];
      return calls.map((call) => [
        `a phrase cut by quotes in an argument: ${call("...")}`,
        call("SENHA='vento 'brando azul'"),
        call(`SENHA='${MARK}`),
      ]);
    })(),
    [
      "a phrase after a cut phrase",
      'senha: "vento brando az\nveracrypt /p "laranja firme" /q',
      `senha: "${MARK}\nveracrypt /p "${MARK}" /q`,
    ],
    [
      "a phrase after a value with no last quote, on the same line",
      'senha: "a senha: "laranja firme violeta"',
      `senha: "${MARK}`,
    ],
    [
      "a phrase of the shell with a quote and a last backslash, in JSON",
      String.raw`{"linha":"SENHA='d'\\''agua brando fim\\' make"}`,
      `{"linha":"SENHA='${MARK}' make"}`,
    ],
    [
      "a phrase with quotes that nothing escapes",
      'senha: "vento "brando" azul"\nnome',
      'senha: "@\nnome'.replace("@", MARK),
    ],
    [
      "a phrase in German quotes",
      "senha: „vento brando azul“, nome",
      "senha: „@“, nome".replace("@", MARK),
    ],
    [
      "a phrase between two closing curved quotes",
      "senha: ”vento brando azul”",
      "senha: ”@".replace("@", MARK),
    ],
    ["a phrase in angled quotes", "senha: ‹vento brando azul›", "senha: ‹@›".replace("@", MARK)],
    [
      "a phrase of a variable inside quotes",
      'docker run -e "SENHA=vento brando azul" imagem',
      'docker run -e "SENHA=@" imagem'.replace("@", MARK),
    ],
    [
      "a phrase of a variable exported inside quotes",
      "export 'BACKUP_PASSPHRASE=vento brando azul'",
      "export 'BACKUP_PASSPHRASE=@'".replace("@", MARK),
    ],
    [
      "a phrase given to setenv",
      'setenv SENHA "vento brando azul"',
      'setenv SENHA "@"'.replace("@", MARK),
    ],
    [
      "a phrase given to set of fish",
      'set -gx SENHA "vento brando azul"',
      'set -gx SENHA "@"'.replace("@", MARK),
    ],
    [
      "a phrase given to Set-Item",
      'Set-Item -Path Env:SENHA -Value "vento brando azul"',
      'Set-Item -Path Env:SENHA -Value "@"'.replace("@", MARK),
    ],
    [
      "a phrase given to Set-Item by position",
      "set-item env:SENHA 'vento brando azul'",
      "set-item env:SENHA '@'".replace("@", MARK),
    ],
    [
      "a phrase after options with values",
      'ConvertTo-SecureString -AsPlainText:$true -Force:$true -String "vento brando azul"',
      'ConvertTo-SecureString -AsPlainText:$true -Force:$true -String "@"'.replace("@", MARK),
    ],
    [
      "a password and the word after the sign that ends its command, which stays",
      "curl -u ana:ventobrando|echo -u ajuda:documentacao",
      "curl -u ana:@|@ -u ajuda:documentacao".replaceAll("@", MARK),
    ],
    [
      "both parts of a password with a sign that ends a command",
      "curl -u ana:vento&brando\\;azul; https://x.test",
      "curl -u ana:@&@; https://x.test".replaceAll("@", MARK),
    ],
    [
      "both passwords of a command with a tab that a string has",
      'curl -u ana:ventoazul47\\t--proxy-user \\"bob:cobre cinza firme\\" https://x.test',
      `curl -u ana:${MARK} \\"bob:${MARK}\\" https://x.test`,
    ],
    [
      "the passwords of two commands with tabs that a string has",
      'curl -u ana:ventoazul;curl\\t-u\\t\\"bob:cobre cinza firme\\" https://x.test',
      `curl -u ana:${MARK};${MARK}\\" https://x.test`,
    ],
    [
      "a password that ends with a backslash, and not what comes after it",
      "curl -u ana:vento\\\\ https://x.test",
      `curl -u ana:${MARK} https://x.test`,
    ],
    [
      "the passwords of two options, the second one short, after a tab that a string has",
      'curl -u ana:ventoazul47\\t-U \\"bob:cobre cinza firme\\" https://x.test',
      `curl -u ana:${MARK} \\"bob:${MARK}\\" https://x.test`,
    ],
    [
      "a plain text with short options after a tab that a string has",
      "ConvertTo-SecureString\\tventobrando\\t-a\\t-f",
      `ConvertTo-SecureString\\t${MARK}`,
    ],
    [
      "a password that ends with a backslash, and not the comment after it",
      "app --password ventobrando47\\ # nota",
      `app --password ${MARK} # nota`,
    ],
    [
      "the passwords of two options of curl with a space after a backslash",
      'curl -u ana:ventoazul\\ --proxy-user "bob:cobre cinza firme" https://x.test',
      `curl -u ana:${MARK} "bob:${MARK}" https://x.test`,
    ],
    [
      "the passwords of two options with a space after a backslash",
      'app --password vento47\\ --db-password "cobre cinza firme" x',
      `app --password ${MARK} "${MARK}" x`,
    ],
    [
      "the passwords of two options, with the quotes after a tab that a string has",
      'curl -u ana:ventoazul47\\t--proxy-user\\t\\"bob:cobre cinza firme\\" https://x.test',
      `curl -u ana:${MARK}\\" https://x.test`,
    ],
    [
      "the passwords of two options with a tab that a string has",
      'app --password vento47\\t--db-password \\"cobre cinza firme\\" x',
      `app --password ${MARK} \\"${MARK}\\" x`,
    ],
    [
      "the value of an item, and not a path that has the letter of a tab",
      "Set-Item -LiteralPath C:\\temp\\a Env:SENHA ventobrando",
      `Set-Item -LiteralPath C:\\temp\\a Env:SENHA ${MARK}`,
    ],
    [
      "a value that ends with a space, and not the line after it in a string",
      '{"l":"senha: \\"vento brando \\"\\nnome \\"x\\""}',
      `{"l":"senha: \\"${MARK}\\"\\nnome \\"x\\""}`,
    ],
    [
      "the value of an item, and not the command after it",
      "Set-Item Env:SENHA ventobrando; dir",
      `Set-Item Env:SENHA ${MARK}; dir`,
    ],
    [
      "both passwords of a command after a quoted separator",
      'curl -d "; exemplo" -u "bob:vento brando azul" --proxy-user "ana:outra senha" https://x.test',
      'curl -d "; exemplo" -u "bob:@" --proxy-user "ana:@" https://x.test'.replaceAll("@", MARK),
    ],
    [
      "a phrase of an item, and what comes after it when its end is in doubt",
      JSON.stringify({ linha: 'Set-Item -Value ("vento brando azul\\" + $x) -Path Env:SENHA' }),
      JSON.stringify({ linha: 'Set-Item -Value ("@' }).replace("@", MARK),
    ],
    [
      "a phrase of an item with a quote after a backslash and before a semicolon",
      'Set-Item Env:SENHA "vento brando\\"; azul firme"',
      'Set-Item Env:SENHA "@"'.replace("@", MARK),
    ],
    [
      "a phrase sent to ConvertTo-SecureString with two quotes after backslashes",
      'ConvertTo-SecureString "vento brando \\" \\" azul firme" -AsPlainText',
      'ConvertTo-SecureString "@" -AsPlainText'.replace("@", MARK),
    ],
    [
      "the two passwords of a command",
      "curl -u ana:laranja47 --proxy-user 'bob:vento brando azul' https://x.test",
      "curl -u ana:@ --proxy-user 'bob:@' https://x.test".replaceAll("@", MARK),
    ],
    [
      "a phrase sent to ConvertTo-SecureString by a shell",
      "ConvertTo-SecureString 'copo d'\\''agua brando' -AsPlainText",
      "ConvertTo-SecureString '@' -AsPlainText".replace("@", MARK),
    ],
    [
      "a phrase sent to ConvertTo-SecureString",
      '"vento brando azul" | ConvertTo-SecureString -AsPlainText -Force',
      '"@" | ConvertTo-SecureString -AsPlainText -Force'.replace("@", MARK),
    ],
    [
      "a phrase in the C quotes of the shell",
      "SENHA=$'vento brando azul'",
      "SENHA=$'@'".replace("@", MARK),
    ],
    [
      "a phrase in a block of YAML",
      "senha: |-\n  vento brando azul\n  claro\nnome: x",
      "senha: |-\n  @\nnome: x".replace("@", MARK),
    ],
    [
      "a phrase in a list of YAML",
      'senha:\n  - "vento brando azul"',
      'senha:\n  - "@"'.replace("@", MARK),
    ],
    [
      "a phrase that starts a connection string",
      "Password=vento brando azul;Server=x",
      "Password=@;Server=x".replace("@", MARK),
    ],
    [
      "the password of OpenSSL",
      'openssl enc -pass pass:"vento brando azul" -in x',
      'openssl enc -pass pass:"@" -in x'.replace("@", MARK),
    ],
    [
      "the password of cmdkey",
      "cmdkey /add:h /user:adm /pass:ventoazul4719",
      "cmdkey /add:h /user:adm /pass:@".replace("@", MARK),
    ],
    [
      "a phrase with no last quote, and not the next paragraph",
      'senha: "vento brando\n\nOutro texto".',
      `senha: "${MARK}\n\nOutro texto".`,
    ],
    [
      "a value that starts with ! after a value with no last quote",
      'senha: "a\nsenha: "!laranja firme violeta"',
      'senha: "a\nsenha: "@"'.replace("@", MARK),
    ],
    [
      "a value that starts with , after a value with no last quote",
      'senha: "a\nsenha: ",laranja firme violeta"',
      'senha: "a\nsenha: "@"'.replace("@", MARK),
    ],
    [
      "a value that starts with . after a value with no last quote",
      'senha: "a\nsenha: ".laranja firme violeta"',
      'senha: "a\nsenha: "@"'.replace("@", MARK),
    ],
    [
      "a value that starts with ; after a value with no last quote",
      'senha: "a\nsenha: ";laranja firme violeta"',
      'senha: "a\nsenha: "@"'.replace("@", MARK),
    ],
    [
      "a value that starts with ) after a value with no last quote",
      'senha: "a\nsenha: ")laranja firme violeta"',
      'senha: "a\nsenha: "@"'.replace("@", MARK),
    ],
    [
      "a value that starts with # after a value with no last quote",
      'senha: "a\nsenha: "#laranja firme violeta"',
      'senha: "a\nsenha: "@"'.replace("@", MARK),
    ],
    [
      "a value that starts with - after a value with no last quote",
      'senha: "a\nsenha: "-laranja firme violeta"',
      'senha: "a\nsenha: "@"'.replace("@", MARK),
    ],
    [
      "a value that starts with / after a value with no last quote",
      'senha: "a\nsenha: "/laranja firme violeta"',
      'senha: "a\nsenha: "@"'.replace("@", MARK),
    ],
    [
      "a value that starts with % after a value with no last quote",
      'senha: "a\nsenha: "%laranja firme violeta"',
      'senha: "a\nsenha: "@"'.replace("@", MARK),
    ],
    [
      "a value of another name after a value with no last quote",
      'senha: "a\nAPI_KEY: "#laranja47firme"',
      'senha: "a\nAPI_KEY: "@"'.replace("@", MARK),
    ],
    [
      "a command after a value with no last quote",
      'setx SENHA "vento brando\nsetx SENHA ",laranja firme"',
      `setx SENHA "${MARK}\nsetx SENHA "${MARK}"`,
    ],
    [
      "an option after a value with no last quote",
      'veracrypt /p "vento brando\nveracrypt /p ",laranja firme" /q',
      `veracrypt /p "${MARK}\nveracrypt /p "${MARK}" /q`,
    ],
    [
      "a phrase after a curved quote with no pair",
      'senha: “vento brando\nsenha: "laranja firme"\nnome: ”Ana Lima',
      `senha: “${MARK}”Ana Lima`,
    ],
    [
      "a phrase in curved quotes with straight ones",
      'senha: “vento "brando" cauda clara”, nome',
      `senha: “${MARK}”, nome`,
    ],
    [
      "a phrase in curved quotes with curved ones",
      "senha: “vento “brando” cauda clara”, nome",
      `senha: “${MARK}”, nome`,
    ],
    [
      "a phrase in curved quotes after a cut one",
      "senha: “a\nsenha: “laranja firme violeta”",
      `senha: “a\nsenha: “${MARK}”`,
    ],
    [
      "a cut phrase in curved quotes",
      "senha: “vento brando az\nnome: “Ana Lima”",
      `senha: “${MARK}\nnome: “Ana Lima”`,
    ],
    [
      "the value of a named variable in YAML",
      "- name: HERMES_BACKUP_PASSPHRASE\n  value: 'vento brando azul'",
      `- name: HERMES_BACKUP_PASSPHRASE\n  value: '${MARK}'`,
    ],
    ["Telegram", `a ${join("123456789", ":AA", MIXED.slice(0, 33))} b`, `a 123456789${MARK} b`],
  ];
  it.each(CAUGHT)("removes: %s", (_name, text, expected) => {
    NodeAssert.ok(findResidualSecrets(text).length > 0);
    NodeAssert.equal(redact(text), expected);
    NodeAssert.equal(redact(expected), expected);
    NodeAssert.deepEqual(findResidualSecrets(expected), []);
  });

  // The same value in a file, in a message that quotes the file, and in a record of that message.
  const nested = (value: unknown, layers: number): string =>
    layers === 0 ? JSON.stringify(value) : JSON.stringify(nested(value, layers - 1)).slice(1, -1);
  it.each([
    "vento brando azul\\",
    "vento brando azul\\\\",
    'vento "brando" azul',
    'vento brando "azul"',
    'vento \\"brando\\" azul',
    'vento "brando azul\\',
    "vento\\brando azul",
    "copo d'água no sol",
    "vento brando azul`",
    "vento brando senha: ",
    "vento brando\nazul`",
    "vento brando; Pwd='azul",
    "Abacaxi2026",
    'Abacaxi"2026',
    "Abacaxi2026\\",
  ])("removes %j, however many times the text is escaped", (senha) => {
    for (const layers of [0, 1, 2]) {
      const text = nested({ senha, nome: "Ana Lima" }, layers);
      const expected = nested({ senha: MARK, nome: "Ana Lima" }, layers);
      NodeAssert.ok(findResidualSecrets(text).length > 0, text);
      NodeAssert.equal(redact(text), expected);
      NodeAssert.deepEqual(findResidualSecrets(expected), []);
    }
  });

  it.each([
    ['veracrypt /v x.hc /password "', "vento brando azul", '" /q'],
    ["veracrypt /v x.hc /p '", "vento brando azul", "' /q"],
    ['veracrypt /v x.hc /p "', 'vento ""brando"" azul', '" /q'],
    ['"C:\\Apps\\VeraCrypt.exe" /p "', "vento brando azul", '" /q'],
    ["veracrypt /v x.hc /p ", "vento'brando", " /q"],
    ["veracrypt /v x.hc /p ", "vento47", ""],
    ['curl -u "ana:', "vento brando azul", '" https://x.test'],
    ["curl --user 'ana:", "vento brando azul", "' https://x.test"],
    ['curl -u ana:"', "vento brando azul", '" https://x.test'],
    ["curl -u ana:", "vento47", " https://x.test"],
    ['Server=x;Uid=a;Pwd="', "vento; brando azul", '";'],
    ["Server=x;Uid=a;Pwd='", "vento; brando azul", "';"],
    ["Server=x;Uid=a;Pwd=", "vento brando azul", ";Timeout=3"],
    ["Server=x;Uid=a;Password=", "vento brando azul", ";Timeout=3"],
    ["Cookie: ", `a="x y"; b=${MIXED}`, ""],
    ["senha: “", "vento brando azul", "”, nome"],
    ["senha: ‘", "copo d’água no sol", "’, nome"],
    ["Senha： «", "vento brando azul", "»"],
    ['setx HERMES_BACKUP_PASSPHRASE "', "vento brando azul", '" /m'],
    ["[Environment]::SetEnvironmentVariable('HERMES_BACKUP_PASSPHRASE', '", "vento azul", "', 1)"],
    ['set "HERMES_BACKUP_PASSPHRASE=', "vento brando azul", '" && x'],
    ["set HERMES_BACKUP_PASSPHRASE=", "vento brando azul", ""],
    ['gpg --passphrase "', "vento brando azul", '" -c x'],
    ["New-Item -Password '", "brandoazul", "' -Force"],
    ['ConvertTo-SecureString "', "vento brando azul", '" -AsPlainText'],
    ['convertto-securestring -AsPlainText -Force "', "vento brando azul", '"'],
    ['ConvertTo-SecureString -AsPlainText -String "', "vento brando azul", '" -Force'],
    ['SETX SENHA "', "vento brando azul", '"'],
    ['setx.exe /S casa /U ana /M "SENHA" "', "vento brando azul", '"'],
    ["setx SENHA ", "ventobrando", " /M"],
    ["setx SENHA ", "@ventobrando", " /M"],
    ['Set "Senha=', "vento brando azul", '"'],
    ["cofre:\n  senha: |\n    ", 'vento "brando" azul', '\n  nome: "Ana Lima"'],
    ["senha: |\n  ", 'vento brando\n\n  azul: "claro"\n   fim', '\n\nnome: "Ana Lima"'],
    ["- senha: >-\n    ", "vento brando\n    azul", '\n  nome: "Ana Lima"'],
    ['"senha": |2\n  ', "vento\n  brando azul", "\nnome: x"],
    ["senha: | # do cofre\n ", "vento brando azul", "\nnome: x"],
    ["$senha = @'\n", "vento \\n'@ brando\n '@ azul", "\n'@\nnome"],
    ["$senha = @'\n", "vento brando\\", "\n'@\nnome"],
    ['$senha = @"\r\n', 'vento "@ brando\r\nazul', '\r\n"@; nome'],
    ['Set-Item -Value "', "laranja firme violeta", '" -Path Env:SENHA'],
    ['Set-Item -LiteralPath Env:SENHA -Value "', "laranja firme violeta", '" -Force'],
    ['Set-Item -Force -Path:Env:\\SENHA -Value:"', "laranja firme violeta", '"'],
    ["Set-Item -Value ", "laranjafirme", ' -Path "Env:SENHA"'],
    ['New-Item -Path Env:SENHA -Force -Value "', "laranja firme violeta", '"'],
    ['ConvertTo-SecureString -Force -String:"', "laranja firme violeta", '" -AsPlainText'],
    ["ConvertTo-SecureString -String ", "laranja47firme", " -AsPlainText -Force"],
    ['ConvertTo-SecureString -AsPlainText -Force `\n  -String "', "laranja firme violeta", '"'],
    ['setx SENHA /M "', "laranja firme violeta", '"'],
    ["curl -uana:", "laranja47", " https://x.test"],
    ['curl -sSu "ana:', "laranja firme violeta", '" https://x.test'],
    ['nome: "Ana ", senha: "', " vento brando azul", '"'],
    ['senha: "', "  vento brando", '"'],
    ["f('a b ', senha='", " vento brando azul", "')"],
    ["ConvertTo-SecureString @'\n", "vento d'agua\nbrando", "\n'@ -AsPlainText"],
    ['ConvertTo-SecureString -Force -String @"\n', 'vento "brando"', '\n"@'],
    ["Set-Item -Path Env:SENHA -Value @'\n", "vento d'agua", "\n'@ -Force"],
    ['5" de altura, senha: "', " vento brando azul", '"'],
    ['veracrypt -p"', "vento brando azul", '" x.hc'],
    ['veracrypt /v x.hc ^\n /password "', "vento brando azul", '" /q'],
    ["curl -u 'ana':'", "vento brando azul", "' https://x.test"],
    ['curl -s \\\n  -u "ana:', "vento brando azul", '" \\\n  https://x.test'],
    ['gpg -c \\\n  --passphrase \\\n  "', "vento brando azul", '" x'],
    ['ConvertTo-SecureString ("', "vento brando azul", '") -AsPlainText'],
    ['Set-Content Env:SENHA "', "vento brando azul", '"'],
    ['setx -m SENHA "', "vento brando azul", '"'],
    ["gpg --passphrase “", "vento brando azul", "” x"],
    ["setx SENHA “", "vento brando azul", "” /M"],
    ["Set-Item -Value „", "vento brando azul", "“ -Path Env:SENHA"],
    ["ConvertTo-SecureString ‘", "vento brando azul", "’ -AsPlainText"],
    ["veracrypt /p “", "vento brando azul", "” /q"],
    ["curl -u “ana:", "vento brando azul", "” https://x.test"],
    ["curl -u ana:“", "vento brando azul", "” https://x.test"],
    ["setx SENHA ", ")ventobrando", " /M"],
    ['"', 'vento `"brando`" azul', '" | ConvertTo-SecureString -AsPlainText -Force'],
    [
      '$x = "a"; "',
      "vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando vento brando azul",
      '" | ConvertTo-SecureString -AsPlainText -Force',
    ],
    ["'", "copo d''agua brando", "' |ConvertTo-SecureString -AsPlainText"],
    ["“", "vento brando azul", "” | ConvertTo-SecureString -AsPlainText"],
    ["@'\n", "vento 'brando'\nazul", "\n'@ | ConvertTo-SecureString -AsPlainText"],
    ["gpg '--passphrase' '", "vento brando azul", "' -c x"],
    ['spawn("gpg", ["--passphrase", "', "vento brando azul", '", "-c"])'],
    ['gpg --passphrase\t"', "vento brando azul", '" -c x'],
    ['${env:SENHA} = "', "vento brando azul", '"'],
    ["set SENHA = ", "vento brando azul", ""],
    ['cfg["password"] = "', "vento brando azul", '"'],
    ["cfg['senha']='", "vento brando azul", "'"],
    ['senha\t:\t"', "vento brando azul", '"'],
    ['senha: !!str "', "vento brando azul", '"'],
    ["senha: &cofre '", "vento brando azul", "'"],
    ['curl -u "Ana Lima:', "vento brando azul", '" https://x.test'],
    ['curl -u ":', "vento brando azul", '" https://x.test'],
    ['add key="Password" value="', "vento brando azul", '" '],
    // The arguments before the value do not matter, whatever they are.
    ['ConvertTo-SecureString -OutBuffer 1 -String "', "vento brando azul", '" -AsPlainText'],
    ['ConvertTo-SecureString -SecureKey (Get-Key 1) -String "', "vento brando azul", '"'],
    ['Set-Item -Path ("Env:SENHA") -Value "', "vento brando azul", '"'],
    ['Set-Item -Value ("', "vento brando azul", '") -Path ("Env:SENHA")'],
    ['Set-Item Env:SENHA -Value "', "Env:BACKUP_SENHA", '"'],
    ['Set-Item -Value "', "Env:BACKUP_SENHA", '" -Path Env:SENHA'],
    ["Set-Item Env:SENHA ", "laranja47", " "],
    [
      'Set-Item -Filter a -Include b -Exclude c -ItemType d -Type e -Encoding f -OutVariable g -ErrorAction h Env:SENHA "',
      "vento brando azul",
      '"',
    ],
    // Two grave accents are one in the value, so the quote after them ends it.
    ['"', "vento\n\nbrando azul``", '" | ConvertTo-SecureString -AsPlainText; "fim"'],
    ["dir\nSet-Item Env:SENHA ", "laranja47", " "],
    ["Set-Item Env:SENHA ", ")laranja47", ""],
    ['curl -d "flag -u ana:$x" --user "bob:', "vento brando azul", '" https://x.test'],
    ["curl -H 'X: --user a:$b' -u ana:", "laranja47", " https://x.test"],
    ['curl -u "$conta" --proxy-user "bob:', "vento brando azul", '" https://x.test'],
    ["curl -d \"it's -u a\" -u ana:'", "vento brando azul", "' https://x.test"],
    ['veracrypt /v "a /p $b.hc" /p "', "vento brando azul", '" /q'],
    ['veracrypt /v "C:/a b/x.hc" /k "" /password "', "vento brando azul", '" /q'],
    // In PowerShell a backslash is a character as any other, and a line can end after a pipe.
    ['"', "vento brando\\", '" | ConvertTo-SecureString -AsPlainText -Force'],
    ["'", "vento brando\\", "' |\n  ConvertTo-SecureString -AsPlainText -Force"],
    ['"', 'vento ""brando"" azul\\', '" |\r\n  ConvertTo-SecureString -AsPlainText'],
    ['"', 'vento `"brando`" azul\\', '" | ConvertTo-SecureString -AsPlainText'],
    ['"', "vento\n\nbrando azul", '" | ConvertTo-SecureString -AsPlainText'],
    ['"', "vento brando azul", '" `\n  | ConvertTo-SecureString -AsPlainText -Force'],
    ['("', "vento brando azul", '") | # nota\n  ConvertTo-SecureString -AsPlainText'],
    ["@'\n", "vento 'brando'\nazul", "\n'@ |\n  ConvertTo-SecureString -AsPlainText"],
    ["“", "vento brando azul", "” |\n  ConvertTo-SecureString -AsPlainText"],
    ['"', "vento brando\\", '" | Set-Item -Path Env:SENHA'],
    ['Set-Item -Value "', "vento brando\\", '" -Path Env:SENHA'],
    ['Set-Item -Path Env:SENHA -Value "', "vento brando\\", '" -Force'],
    ['ConvertTo-SecureString "', "vento brando\\", '" -AsPlainText -Force'],
    ["ConvertTo-SecureString -String '", "vento brando\\", "' -AsPlainText -Force"],
    ['Set-Item Env:SENHA (\n  "', "vento brando azul", '")'],
    ["Set-Item -Path Env:SENHA -Value ( “", "vento brando azul", "” )"],
    ["ConvertTo-SecureString ( ‘", "vento brando azul", "’ ) -AsPlainText"],
    ['Set-Item Env:SENHA (("', "vento brando azul", '"))'],
    ['Set-Item -Value (\n  "', "vento brando azul", '"\n) -Path Env:SENHA'],
    ['Set-Item Env:SENHA "', "vento brando azul", '" -Confirm:$false; npm test'],
    ['"', "vento brando azul", '" | Set-Item Env:SENHA -ErrorAction Stop; npm test'],
    ["(@'\n", "vento brando azul", "\n'@) | Set-Item Env:SENHA"],
    ['Set-Item\tEnv:SENHA\t-Force\t-Value\t"', "vento brando azul", '"\t-Verbose'],
    ["ConvertTo-SecureString -ErrorAction Stop\t-String\t'", "vento brando azul", "'"],
    ["curl\t-sS\t-u\t'ana:", "vento brando azul", "'\thttps://x.test"],
    ['app\t--password\t"', "vento brando azul", '"'],
    ['veracrypt\t/v x.hc\t/p\t"', "vento brando azul", '"\t/q'],
    ['setx ^\n  SENHA ^\n  "', "vento brando azul", '"'],
    ['setx\tSENHA\t"', "vento brando azul", '"'],
    ['senha = ( "', "vento brando azul", '" )'],
    ['Set-Item <# nota #> -Path Env:SENHA -Value "', "vento brando azul", '"'],
    ['"', "vento brando azul", '" | Set-Item <# nota #> -Path Env:SENHA'],
    ['curl -d "; a" -H ", b" -d ") c" -d ": d" -u ana:$x -u "bob:', "vento brando azul", '"'],
    ['"', "vento brando azul", '" | <# converter # agora #> ConvertTo-SecureString -AsPlainText'],
    ['"', "vento brando azul", '" <# a\n b #> | ConvertTo-SecureString -AsPlainText'],
    ['"', "vento brando azul", '" | & ConvertTo-SecureString -AsPlainText'],
    ['"', "vento brando azul", "\" | & 'ConvertTo-SecureString' -AsPlainText"],
    ['"', "vento brando azul", '" | . Set-Item <# a #> Env:SENHA'],
    ['"', "vento brando azul", '" | & <# nota #> ConvertTo-SecureString -AsPlainText'],
    ['"', "vento brando azul", `" <# ${LONG} #> | ConvertTo-SecureString -AsPlainText`],
    ['"', "vento brando azul", `" | <# ${LONG} #> ConvertTo-SecureString -AsPlainText`],
    ['"', "vento brando azul", `" | # ${LONG}\n Set-Item Env:SENHA`],
    ["x 'a'; \"", "vento' #brando", '" `\n | ConvertTo-SecureString -AsPlainText'],
    [`Set-Item <# ${LONG} #> Env:SENHA <# ${LONG} #> "`, "vento brando azul", '"'],
    ["Set-Item -Value ", "vento\\", " <# nota #> -Path Env:SENHA"],
    ["Set-Item Env:SENHA ", "ventobrando\\", " # nota"],
    ["curl -u ana:", "vento\\ /brando", " https://x.test"],
    ["curl -u ana:", "vento\\ -brando", " https://x.test"],
    ['"', "vento brando azul", '" | & “ConvertTo-SecureString” –AsPlainText –Force'],
    ["“", "vento brando azul", "” | & ‘Set-Item’ “Env:SENHA”"],
    ["& “Set-Item” “Env:SENHA” “", "vento brando azul", "”"],
    ["& „Set-Item“ –Value ", "ventobrando", " –Path ‘Env:SENHA’"],
    ["’", "vento brando azul", "’ | ConvertTo-SecureString -AsPlainText"],
    ["“", "vento brando azul", '" | Set-Item Env:SENHA'],
    ['"', "vento brando azul", "„ | Set-Item Env:SENHA"],
    ["“", "vento “”brando”„ azul", "“ | Set-Item Env:SENHA"],
    ["“", "vento `”brando`“ azul", "” | Set-Item Env:SENHA"],
    ["(‛", "vento brando azul", "‚) | ConvertTo-SecureString -AsPlainText"],
    ["@’\n", "vento brando\nazul forte", "\n’@ | Set-Item Env:SENHA"],
    ["@‛\n", "vento brando\nazul forte", "\n'@ | Set-Item Env:SENHA"],
    ["Set-Item Env:SENHA ’", "vento brando azul", "’ -Force"],
    ["ConvertTo-SecureString -String ‛", "vento brando azul", "’ -AsPlainText"],
    ["app --password ’", "copo d’água brando", "’ -x"],
    ["curl -u ’ana:", "vento brando azul", "’ https://x.test"],
    ["veracrypt /p ‛", "vento brando azul", "‛ /q"],
    ["setx SENHA ’", "vento brando azul", "’ /M"],
    ["senha: ’", "vento brando azul", "’, nome"],
    ["'", 'vento" # brando azul', "'\n | ConvertTo-SecureString -AsPlainText"],
    ['"', "vento brando azul", '" # origem\n | ConvertTo-SecureString -AsPlainText'],
    ["'", "vento brando azul", "' # d'agua\r\n  # outra\n\n  | Set-Item Env:SENHA"],
    ["@'\n", "vento brando azul", "\n'@ <# a #> # nota\n| Set-Item Env:SENHA"],
    [`curl --user "o'connor:`, "vento brando azul", '" https://x.test'],
    [`curl --proxy-user “o'connor:`, "vento brando azul", "” https://x.test"],
    [`curl -u "ana d'avila:`, "vento brando azul", '" https://x.test'],
    [`curl -u 'ana"b:`, "vento brando azul", "' https://x.test"],
    [`curl -u "o\\"connor:`, "vento brando azul", '" https://x.test'],
    [`curl -u 'o'\\''connor:`, "vento brando azul", "' https://x.test"],
    ["curl -u o'connor:", "ventoazul47", " https://x.test"],
    ['curl -u "$USER:', "vento brando azul", '" https://x.test'],
    ['curl -u "${USER}:', "vento brando azul", '" https://x.test'],
    ['curl -u "$env:USERNAME:', "vento brando azul", '" https://x.test'],
    ["curl -u ${env:USERNAME}:", "ventoazul47", " https://x.test"],
    ["curl -u $USER:", "ventoazul47", " https://x.test"],
    ["curl --user '<usuario>:", "vento brando azul", "' https://x.test"],
    ['curl -u "$USER":"', "vento brando azul", '" https://x.test'],
    ['Set-Item Env:API_KEY "', "ventoazul47", '"'],
    ["Set-Item Env:SENHA_DO_BANCO ", "ventoazul47", " -Force"],
    ['"', "ventoazul47", '" | Set-Item Env:GITHUB_TOKEN'],
    ["setx AWS_SECRET_ACCESS_KEY ", "ventoazul47", " /M"],
    ['setx CLIENT_SECRET "', "ventoazul47", '"'],
    ["set -gx api_key ", "ventoazul47", ""],
    ["setenv SSH_PRIVATE_KEY '", "ventoazul47", "'"],
    ['set "API_TOKEN=', "vento brando 47", '"'],
    ["docker run -e 'API_TOKEN=", "vento brando 47", "' x"],
    ['{"name":"API_KEY","value":"', "ventoazul47", '"}'],
    ["- name: GITHUB_TOKEN\n  value: ", "ventoazul47", ""],
    ['[Environment]::SetEnvironmentVariable("API_KEY", "', "ventoazul47", '", "User")'],
    ["gh auth --token ", "ventoazul47", " -h x"],
    ['app --api-key "', "ventoazul47", '" -x'],
    ["app --client-secret='", "vento brando azul", "' -x"],
    ["app --secret-key ", "ventoazul47", " -x"],
    ['app --secret-key "', "vento brando azul", '" -x'],
    ['secretKey: "', "ventoazulforte", '"'],
    ['export API_KEY="', "vento brando azul", '"'],
    ["docker run -e CLIENT_SECRET='", "vento brando azul", "' x"],
    ['$env:GITHUB_TOKEN = "', "vento brando azul", '"'],
    ['API_KEY = "', "vento brando azul", '"'],
    ['API_KEY: "', "vento brando azul", '"'],
    ['"CLIENT_SECRET" : "', "vento brando azul", '", x'],
    ['process.env.API_KEY = "', "vento brando azul", '";'],
    ['$env:api_key = "', "vento brando azul", '"'],
    ["import.meta.env.TOKEN_DO_BANCO = '", "vento brando azul", "';"],
    ["mysql --password ", "vento4;brando", " -u ana"],
    ['process.env.API_KEY || "', "vento brando azul", '";'],
    ["process.env.SENHA ??= '", "vento brando azul", "';"],
    ['os.environ.get("API_KEY", "', "vento brando azul", '")'],
    ['os.getenv("API_KEY", "', "vento brando azul", '")'],
    ['Deno.env.set("API_KEY", "', "vento brando azul", '");'],
    ['env::set_var("API_KEY", "', "vento brando azul", '");'],
    ['System.setProperty("API_KEY", "', "vento brando azul", '");'],
    ['const API_KEY: string = "', "vento brando azul", '";'],
    ['API_KEY: str = "', "vento brando azul", '"'],
    ['const API_KEY: string | undefined = "', "vento brando azul", '";'],
    ['const SENHA: string  = "', "vento brando azul", '";'],
    ['API_KEY  :  Optional[str]  =  "', "vento brando azul", '"'],
    ['const API_KEY: Record<string, string> = "', "vento brando azul", '";'],
    ['TOKEN_ERROR_TRACKING="', "vento brando azul", '"'],
    ['API_KEY: "', "Digite a senha do sistema", '"'],
    ['API_KEY := "', "vento brando azul", '"'],
    ['Set-Item -Path Env:API_KEY_HEADER -Value "', "X-Api-Key: vento brando azul", '"'],
    ['{"name":"WEBHOOK_SECRET_URL","value":"', "https://x.test/ventoazul47", '"}'],
    ["setx TOKEN_NAME ", "ventoazul47", ""],
    ['ERROR_TRACKING_CLIENT_SECRET="', "vento brando azul", '"'],
    ['MISSING_PEOPLE_API_KEY="', "vento brando azul", '"'],
    ['SENHA_DO_BANCO="', "vento brando azul", '"'],
    ["DB_PASSWORD_PROD: '", "vento brando azul", "'"],
    ['export SECRET_KEY_BASE="', "vento brando azul", '"'],
    ['API_KEY ?= "', "vento brando azul", '"'],
    ['SENHA ?= "', "vento brando azul", '"'],
    ['process.env[ "API_KEY" ] = "', "vento brando azul", '";'],
    ['[Environment]::SetEnvironmentVariable( "API_KEY" , "', "vento brando azul", '", "User" )'],
    ["SetEnvironmentVariable(\n  'API_KEY',\n  '", "vento brando azul", "',\n  'User')"],
    ['definir( "SENHA", "', "vento brando azul", '" )'],
    ['os.environ.setdefault("API_KEY", "', "vento brando azul", '")'],
    ['curl -u "ana":"', "vento brando azul", '" https://x.test'],
    ['${env:API_KEY} = "', "ventoazul47", '"'],
    ['${env:API_KEY} ?? "', "vento brando azul", '"'],
    ['API_KEY = ["', "vento brando azul", '"]'],
    ['API_KEY = ["', "ventoazul47", '", "outro valor"]'],
    ['${env:SENHA} ??= "', "vento brando azul", '"'],
    ["process.env['API_KEY'] = '", "ventoazul47", "';"],
    ['os.environ["GITHUB_TOKEN"]="', "ventoazul47", '"'],
    ["’nota\nsenha: “", "vento dos pais’ brando", "”, nome"],
    ["“", 'vento "brando" azul', "” | ConvertTo-SecureString -AsPlainText"],
    ["“", '"vento "brando azul', "” | ConvertTo-SecureString -AsPlainText"],
    ["Set-Item Env:SENHA -Value (”", "vento brando\nazul forte", "„) -Force"],
    ["Set-Item -Value “", "vento {brando azul", "„ `\n  -Path 'Env:SENHA'"],
    ["Set-Item -Value '", "vento brando azul", "‛ -Force `\n  -Path Env:SENHA"],
    ["ConvertTo-SecureString –String “", "vento brando azul", "” –AsPlainText"],
    ["ConvertTo-SecureString ", "ventobrando", " –AsPlainText"],
    ["& “C:\\a b\\veracrypt.exe” /p “", "vento brando azul", "” /q"],
    ["& 'setx' SENHA “", "vento brando azul", "”"],
    ["curl –u “ana:", "vento brando azul", "” https://x.test"],
    ["app —password “", "vento brando azul", "” –x"],
    ["$senha = @“\n", "vento\nbrando", "\n”@"],
    ['Set-Item <#nota Env:SENHA "', "vento brando azul", '"'],
    ["Set-Item -Path Env:SENHA -Value ", "vento`&brandoforte", " -Force"],
    ["Set-Item Env:SENHA ", "vento` brando`;azul", "; dir"],
    ["`Set-Item Env:SENHA ", "vento`&brando", "` depois"],
    ["Set-Item -Value ", "vento\\", " Env:SENHA"],
    ["curl -u ana:", "vento\\ brando", " https://x.test"],
    ["mysql --password ", "vento4\\ brando", " -u ana"],
    ["ConvertTo-SecureString ", "ventobrando", " -AsPlainText -Force"],
    ["ConvertTo-SecureString -AsPlainText ", "ventobrando", " -Force"],
    ['ConvertTo-SecureString -Foo bar -a -f -s "', "vento brando azul", '"'],
    ["ConvertTo-SecureString -Force -AsPlainText:$true ", "ventobrando", ""],
    ['ConvertTo-SecureString -AsPlainText:$true "', "vento brando azul", '" -Force'],
    ['& "ConvertTo-SecureString" "', "vento brando azul", '" -AsPlainText'],
    ['ConvertTo-SecureString <# a #> -String <# "b" #> "', "vento brando azul", '" -AsPlainText'],
    ["Set-Item Env:SENHA -Value ", `${"a".repeat(300)}fim`, " -Force"],
    ["curl -u ana:", `${"a".repeat(300)}fim`, " https://x.test"],
    ["mysql --password ", `4${"a".repeat(300)}fim`, " -u ana"],
    ["mysql --password ", `${"a".repeat(300)}4fim`, " -u ana"],
    ['curl -d" foo" -u $x -u "bob:', "vento brando azul", '" https://x.test'],
    ['curl -d" foo" -u "bob:$x" --proxy-user "ana:', "vento brando azul", '" https://x.test'],
    ["curl -d'nota -u a:$c' -u \"bob:", "vento brando azul", '" https://x.test'],
    ['curl -F x="nota -u a:$c" -u "bob:', "vento brando azul", '" https://x.test'],
    ['curl --data=" foo" -u "bob:$x" --proxy-user "ana:', "vento brando azul", '"'],
    ['curl -F nota="; foo" -u "bob:$x" --proxy-user "ana:', "vento brando azul", '"'],
    ["setx SENHA ", `${"a".repeat(300)}fim`, ""],
    ["x=1;Pwd=", `${"ab ".repeat(100)}fim`, ";y=2"],
    ["x=1;Password=", `${"ab ".repeat(100)}fim`, ";y=2"],
    ['ConvertTo-SecureString -AsPlainText "', "vento brando\nazul claro\\", '" # uso local'],
    ['Set-Item Env:SENHA "', "vento brando\nazul claro\\", '" 2>$null'],
    ['Set-Item -Value "', "vento brando azul", '" 2>$null -Path Env:SENHA # uso local'],
    ['curl -d " foo -u ana:$x" -d "a "\t--user "bob:', "vento brando azul", '" https://x.test'],
    ['Set-Item -Value ("', "vento brando azul\\", '") -Path Env:SENHA'],
    ['Set-Item -Value ( "', "vento brando azul\\", '" ) -Force `\n  -Path "Env:SENHA"'],
    ["Set-Item -Value ('", "vento brando azul\\", "'\n) -Force -Path Env:SENHA"],
    ['curl -d " foo -u ana:$x" --user "bob:', "vento brando azul", '" https://x.test'],
    ["curl -H ' ' -d ' -u ana:$x ' -u 'bob:", "vento brando azul", "' https://x.test"],
    ['senha: !!str &cofre "', "vento brando azul", '"'],
    ["senha: &cofre !!str |\n  ", "vento brando azul", "\nnome: x"],
    ["curl -u ana:", "ventobrando", " https://x.test && echo -u ajuda:documentacao"],
    ["curl -u ana:", "ventobrando", " https://x.test; echo -u ajuda:documentacao"],
    ["curl -u ana:", "ventobrando", " https://x.test # veja -u ajuda:documentacao"],
    ["curl -u ana:", "ventobrando", " https://x.test/?a=1\\&b=2 -o x"],
    ["curl https://x.test/?a=1\\&b=$c -o -u -u ana:", "ventobrando", ""],
    ['set \\\n  -g SENHA "', "vento brando azul", '"'],
    ['senha = (\n  "', "vento brando azul", '"\n)'],
    ['openssl enc -passout "pass:', "vento brando azul", '" -in x'],
    ['ConvertTo-SecureString -SecureKey (\n  Get-Key 1\n) -String "', "vento brando azul", '"'],
    ['"', "vento brando azul", '" | Set-Item `\n  -Path Env:SENHA'],
    ['"', "vento brando azul", '" | Set-Item -Force `\r\n  -Path `\r\n  Env:SENHA'],
    ['"', "vento brando azul", '" | # uma # nota\n  # outra\n  Set-Item Env:SENHA'],
    ['"', "vento brando azul", '"\u00a0|\u00a0Set-Item\u00a0Env:SENHA'],
    ['set\u00a0-g SENHA "', "vento brando azul", '"'],
    ["set\u00a0SENHA\u00a0=", "vento brando azul", ""],
    ['curl\u00a0-u\u00a0"ana:', "vento brando azul", '" https://x.test'],
    ['"', 'vento `"brando`"', '" | ConvertTo-SecureString -AsPlainText'],
    ['Set-Item -Value "', 'vento `"brando`"', '" -Path Env:SENHA'],
    ['Set-Item Env:SENHA "', "vento (brando\nazul", '"; dir'],
    ['Set-Item Env:SENHA "', "vento brando=", '"\ndir'],
    ['ConvertTo-SecureString -ErrorAction "Stop" -String "', "vento brando azul", '" -AsPlainText'],
    ['ConvertTo-SecureString -ErrorAction Stop -Force "', "vento brando azul", '"'],
    ["ConvertTo-SecureString -AsPlainText -String ", "ventobrando", " -Force"],
    ['ConvertTo-SecureString `\n  -AsPlainText -String "', "vento brando azul", '"'],
    ['Set-Item `\n  -Path Env:SENHA `\n  -Value "', "vento brando azul", '"'],
    ['Set-Item -ErrorAction "Stop" Env:SENHA "', "vento brando azul", '"'],
    ['curl -u \\\n  "ana:', "vento brando azul", '" https://x.test'],
    ['curl \\\n-u "ana:', "vento brando azul", '" https://x.test'],
    ['veracrypt /p ^\n  "', "vento brando azul", '" /q'],
    ['senha: "', "vento brando;Pwd='azul claro", '"'],
    ['senha: "', "vento -Password 'azul", '", nome'],
    ['dir\n  setx SENHA `\n "', "vento brando azul", '"'],
    ["set SENHA=", "ventoazul\\brando4719", ""],
    ['docker run -e "SENHA=', "vento brando azul", '" imagem'],
    ['senha: "', ",vento brando azul", '"'],
    ["password='", ";vento brando", "'"],
    ['echo "x ("\nsenha: "', "  vento brando", '"'],
    ['dir\nsetx SENHA "', "vento brando azul", '"'],
    ['dir\nset "SENHA=', "vento brando azul", '"'],
    ['dir\nConvertTo-SecureString "', "vento brando azul", '" -AsPlainText'],
    ['dir\nSet-Item Env:SENHA "', "vento brando azul", '"'],
    ['dir\nveracrypt /p "', "vento brando azul", '" /q'],
    ['dir\ncurl -u "ana:', "vento brando azul", '" https://x.test'],
    ["dir\r\nCookie: ", `a=${MIXED}`, ""],
    ["dir\nMY_TOKEN_X=", "ventobrando", ""],
    ["set -gx SENHA '", "vento brando azul", "'"],
    ['Set-Item Env:SENHA -Value "', "vento brando azul", '"'],
    ['"', "vento brando azul", '" | ConvertTo-SecureString -AsPlainText -Force'],
    ['"', "copo d'agua brando", '" | CONVERTTO-SECURESTRING -AsPlainText -Force'],
    ['{\n  "name": "SENHA",\n  "value": "', "vento brando azul", '"\n}'],
    ["- name: SENHA\n  value: ", "vento brando azul", ""],
    ["SENHA=$'", "vento brando azul", "' make"],
    ["senha:\n  - '", "vento brando azul", "'"],
    ["senha: |\n  ", "vento brando azul", "\nnome: x"],
    ['openssl enc -pass pass:"', "vento brando azul", '" -in x'],
    ["senha: „", "vento “brando” azul", "“, nome"],
    ["senha: ‹", "vento brando azul", "›, nome"],
    ["set SENHA=", "copo d'agua brando", "& dir"],
    ["mysql --password ", "ventoazul47", " -u ana"],
    ['VERACRYPT.EXE /V x.hc /P "', "vento brando azul", '" /Q'],
    ['CURL -u "ana:', "vento brando azul", '" https://x.test'],
    ['{"name":"password","value":"', "vento brando azul", '"}'],
    ["senha => '", "vento brando azul", "'"],
    ["senha = '", "copo d\\'agua brando", "';"],
    ['if (senha === "', "vento brando azul", '")'],
    ['const senha: string = "', "vento brando azul", '";'],
    ['password: r"', "vento brando azul", '"'],
    ['senha = ("', "vento brando azul", '")'],
    ['**Senha:** "', "vento brando azul", '"'],
    ['Senha: **"', "vento brando azul", '"**'],
    ['Senha do cofre de backup: "', "vento brando azul", '"'],
    ['senha (backup): "', "vento brando azul", '"'],
    ['{"name":"HERMES_BACKUP_PASSPHRASE","value":"', "vento brando azul", '"}'],
  ])("removes what comes after %j, however many times it is escaped", (before, secret, after) => {
    const lines = [(line: string) => line];
    for (const layers of [0, 1, 2]) lines.push((linha) => nested({ linha, nome: "Ana" }, layers));
    for (const line of lines) {
      const text = line(before + secret + after);
      const expected = line(before + MARK + after);
      NodeAssert.ok(findResidualSecrets(text).length > 0, text);
      NodeAssert.equal(redact(text), expected);
      NodeAssert.deepEqual(findResidualSecrets(expected), []);
    }
  });
  it.each([
    [{ Cookie: `a=${MIXED}` }, { Cookie: MARK }],
    [{ Authorization: `Basic ${MIXED}` }, { Authorization: `Basic ${MARK}` }],
  ])("removes the header %j, however many times it is escaped", (header, expected) => {
    for (const layers of [0, 1, 2]) {
      NodeAssert.equal(redact(nested(header, layers)), nested(expected, layers));
    }
  });

  it("finds the name of the item before a comment that has a quote", () => {
    const line = "Set-Item -Value 'vento brando‘ <# d'agua ' #> -Path Env:SENHA";
    NodeAssert.equal(redact(line), `Set-Item -Value '${MARK}'agua ' #> -Path Env:SENHA`);
  });

  it.each([
    ["echo d 'agua\n'", "’vento brando azul", "'"],
    ["app -p '’azul\n“", "vento dos pais’ brando", "”"],
    ["senha: 'vento “brando azul'\n“", '"vento brando azul', "”"],
  ])(
    "finds the value of a pipe after %j, where a quote closes nothing",
    (before, secret, after) => {
      const command = " | ConvertTo-SecureString -AsPlainText";
      const output = redact(before + secret + after + command);
      NodeAssert.equal(
        output.slice(output.lastIndexOf("\n")),
        `\n${before.at(-1)}${MARK}${after}${command}`,
      );
    },
  );

  // A backslash and a `t` can also be a part of the value, so what comes after them goes with it.
  it.each([
    ["Set-Item -Path Env:SENHA -Value ", "laranja\\t-violaforte", " -Force"],
    ["Set-Item -Value ", "\\tlaranja\\t-violaforte", " -Path Env:SENHA"],
    ["curl -u ana:", "laranja\\t-violaforte", " https://x.test"],
    ["setx SENHA ", "\\tlaranja", ""],
    ["mysql --password ", "\\t4laranja\\t/a", " -u ana"],
    ["ConvertTo-SecureString -AsPlainText ", "laranja\\t-Force", ""],
    ["Set-Item Env:SENHA -Value ", "laranja\\t-Force", ""],
    ["setx SENHA ", "vento123\\t-Force", " /M"],
    ["setx SENHA ", "vento123\\t'firme", " /M"],
    ["setx SENHA ", 'vento123\\t\\"firme', " /M"],
    ["curl.exe -u ana:", 'laranja\\t\\"violaforte', " https://x.test"],
    ["curl.exe -u ana:", 'laranja\\\\t\\\\\\"violaforte', " https://x.test"],
    ["app --api-key ", 'laranja47\\t\\"violaforte', " -x"],
    ['"', "‘vento brando azul\\", '" | ConvertTo-SecureString -AsPlainText'],
    ["'", "“vento brando azul\\", "' | Set-Item Env:SENHA"],
    ["curl -u ana:", "laranja\\t-Force", " https://x.test"],
    ["curl -u ana:", `vento${"\\".repeat(9)} cobre`, " https://x.test"],
  ])("removes what comes after %j with a backslash and a letter in it", (before, secret, after) => {
    NodeAssert.equal(redact(before + secret + after), before + MARK + after);
  });

  // The quotes stay, because the text around them needs both. The word next to them can be a part
  // of the password, when what looks like a string of JSON is a command.
  it.each(['"', "'"])("leaves the quotes %j after a password and an escaped tab", (quote) => {
    const line = (secret: string, name: string) =>
      `curl -u ana:${secret}\t${quote}${name} texto comum${quote} https://x.test`;
    for (const layers of [1, 2]) {
      const text = (secret: string, name: string) =>
        nested({ linha: line(secret, name), nome: "Ana" }, layers);
      NodeAssert.equal(redact(text("ventoazul47\t-H", "X-Nota:")), text(MARK, MARK));
    }
  });

  it.each(["API_KEY=", "senha: ", "setx SENHA ", "app --password "])(
    "keeps the JSON after %j with a quote inside the password",
    (before) => {
      const around: ReadonlyArray<(line: string) => unknown> = [
        (linha) => ({ linha, nome: "Ana Lima" }),
        (linha) => ({ itens: [linha], nome: "Ana Lima" }),
        (linha) => [linha, -1.5, "Ana Lima"],
        (linha) => [linha, null, "Ana Lima"],
        (linha) => [linha, { nome: "Ana Lima" }],
        (linha) => [linha, ["Ana Lima"]],
        (linha) => [[linha], true, "Ana Lima"],
      ];
      const passwords = [
        ['"', 'ventoA47 "brando" azul'],
        ['"', 'vento "brando azul'],
        ["'", "ventoA47 'brando' azul"],
        ["'", "vento 'brando azul"],
      ];
      for (const [quote, secret] of passwords)
        for (const put of around)
          for (const [indent, lineEnd] of [
            ["", ""],
            ["  ", "\n"],
            ["\t", "\r\n"],
          ])
            for (const layers of [1, 2, 3]) {
              const text = (password: string): string => {
                const line = put(`${before}${quote}${password}`);
                let value = JSON.stringify(line, null, indent).replaceAll("\n", lineEnd ?? "");
                for (let layer = 1; layer < layers; layer += 1) value = JSON.stringify(value);
                return value;
              };
              NodeAssert.equal(redact(text(`${secret}${quote}`)), text(MARK));
            }
    },
  );

  it("removes both parts of a password with a backslash, a letter, and a quote in it", () => {
    const command = String.raw`curl.exe -H "Hora: 10" -u ana:laranja\t\"violaforte https://x.test`;
    NodeAssert.equal(
      redact(command),
      String.raw`curl.exe -H "Hora: 10" -u ana:${MARK}\t\"${MARK} https://x.test`,
    );
  });

  // In a string nothing tells such a tab from that, so the options after it go too, once read.
  it.each([
    ["Set-Item -Value ", "laranja47", "\t-Path\tEnv:SENHA"],
    ["ConvertTo-SecureString\t", "ventobrando", "\t-AsPlainText\t-Force"],
    ["ConvertTo-SecureString\t-Force\t", "ventobrando", "\t-AsPlainText"],
  ])("removes what comes after %j and the options after a tab", (before, secret, after) => {
    NodeAssert.equal(redact(before + secret + after), before + MARK + after);
    NodeAssert.equal(
      redact(JSON.stringify({ linha: before + secret + after, nome: "Ana" })),
      JSON.stringify({ linha: before + MARK, nome: "Ana" }),
    );
  });

  // Every way to give a value to `SENHA` counts for the name of a key too.
  it.each([
    ['var NOME string = "', '"'],
    ["let NOME: &'static str = \"", '";'],
    ['char NOME[] = "', '";'],
    ['define("NOME", "', '");'],
    ["'NOME' => '", "',"],
    [':NOME => "', '"'],
    ['["NOME"] = "', '"'],
    ['System.put_env("NOME", "', '")'],
    ['NOME = r"', '"'],
    ['NOME = @"', '";'],
    ['NOME = ("', '")'],
    ['NOME: !!str "', '"'],
    ['**NOME:** "', '"'],
    ['NOME:\n  - "', '"'],
    ['NOME do cofre: "', '"'],
    ["NOME：“", "”"],
    ['$ENV{NOME} = "', '";'],
    ["NOME: |\n  ", "\nnome: x"],
    ["NOME: >-\n  ", ""],
    ["$NOME = @'\n", "\n'@"],
    ['senha_nome ?= "', '"'],
  ])("removes what comes after %j, whatever the name of the secret", (before, after) => {
    for (const name of ["SENHA", "API_KEY", "DB_PASSWORD_PROD", "GITHUB_TOKEN", "CLIENT_SECRET"]) {
      const text = (secret: string) =>
        before.replace("senha_nome", "senha").replace("NOME", name) + secret + after;
      NodeAssert.equal(redact(text("vento brando azul")), text(MARK));
      NodeAssert.equal(redact(text("ventoazul47")), text(MARK));
    }
  });

  // The same names as with a quoted value, but a word needs a digit.
  it.each([
    ["**Senha:** ", ""],
    ["**Senha**: ", ""],
    ["- *Senha:* ", " (nova)"],
    ["__password:__ ", ""],
    ["**API_KEY:** ", ""],
    ["**Token:** ", ""],
    ["**DB_PASSWORD_PROD:** ", ""],
    ["Senha do cofre: ", ""],
    ["Senha Wi-Fi: ", " na rede Casa"],
    ["**Senha (produção):** ", ""],
    ["API_KEY do projeto: ", ""],
    ["Senha：", ""],
    ["API_KEY ?= ", ""],
    ["SENHA += ", ""],
  ])("removes the word with a digit after %j", (before, after) => {
    const inJson = (line: string) => JSON.stringify({ linha: line, nome: "Ana Lima" }, null, 2);
    for (const written of [String, inJson])
      for (const secret of [
        "ventoazul47",
        "Vento#47!azul",
        "48291034",
        "2026-12-28#vento47",
        "28/12/2026-vento",
        "2026-12-28T19:00vento",
      ]) {
        const read = redact(written(before + secret + after));
        NodeAssert.equal(read, written(before + MARK + after));
      }
  });

  it.each([
    ["DB_PASSWORD_PROD: ", "HQ9SECRET_2026", ""],
    ["DB_PASSWORD_PROD: ", "HQ9SECRET_2026\\foo", ""],
    ["{ API_KEY_PROD: ", "HQ9_TOKEN_2026", " }"],
    ["TOKEN_ENV: ", "HQ9_VENTO_2026\\foo", ""],
    ["TOKEN_ENV: ", "vento_2026", ""],
    ["TOKEN_ENV: ", "HQ9_VENTO_2026\\nfoo", ""],
    ['{"linha":"TOKEN_ENV: ', "HQ9_VENTO_2026\\\\nfoo", '"}'],
    ['{"nota":"Medida de 5\\"","linha":"TOKEN_ENV: ', "HQ9_VENTO_2026\\\\nfoo", '"}'],
    ['{"linha":"Medida de 5\\" TOKEN_ENV: ', "HQ9_VENTO_2026\\\\nfoo", '"}'],
    ['Medida de 5" TOKEN_ENV: ', "HQ9_VENTO_2026\\nfoo", ""],
    ['nota: "cortada\nTOKEN_ENV: ', "HQ9_VENTO_2026\\nfoo", ""],
    ['{"nota":"5\\"","linha":"Senha do cofre: ', "2026-12-28\\\\nvento47", '"}'],
    ['{"linha":"Medida de 5\\"\\nAspa dupla: \\"\\nTOKEN_ENV: ', "HQ9_VENTO_2026\\\\nfoo", '"}'],
    ['{"linha":"Aspa dupla: \\"\\nSenha do cofre: ', "2026-12-28\\\\nvento47", '"}'],
    ['{"linha":"Aspas: \\"TOKEN_ENV: ', "HQ9_VENTO_2026\\\\nfoo", '\\""}'],
    ['Aspa dupla: " TOKEN_ENV: ', "HQ9_VENTO_2026\\nfoo", ""],
    ['Aspas: "TOKEN_ENV: ', "HQ9_VENTO_2026\\nfoo", '"'],
    ['{"nota":"5\\"","linha":"TOKEN_ENV: ', "HQ9_VENTO_2026\\\\nfoo", ""],
    ['{"linha":"\\"TOKEN_ENV: ', "HQ9_VENTO_2026\\\\nfoo", '\\" x"}'],
    ['{"l":"{\\"a\\":\\"5\\u005c\\" TOKEN_ENV: ', "HQ9_VENTO_2026\\\\\\\\nfoo", '\\"}"}'],
    ['["C:\\vento TOKEN_ENV: ', "HQ9_VENTO_2026\\nfoo", '"]'],
    ['"TOKEN_ENV: ', "HQ9_VENTO_2026\\nfoo", '", x'],
    ['{"TOKEN_ENV: ', "HQ9_VENTO_2026\\nfoo", '" x'],
    ['nota: "b": "TOKEN_ENV: ', "HQ9_VENTO_2026\\nfoo", '"'],
    ['Medida 5, "TOKEN_ENV: ', "HQ9_VENTO_2026\\nfoo", '"'],
    ['[nota, "TOKEN_ENV: ', "HQ9_VENTO_2026\\nfoo", '"]'],
    ['{"a" "TOKEN_ENV: ', "HQ9_VENTO_2026\\nfoo", '"}'],
    ['{"a":1 "TOKEN_ENV: ', "HQ9_VENTO_2026\\nfoo", '"}'],
    ['[1}, "TOKEN_ENV: ', "HQ9_VENTO_2026\\nfoo", '"]'],
    ['[[1}, "TOKEN_ENV: ', "HQ9_VENTO_2026\\nfoo", '"]'],
    ['[, "TOKEN_ENV: ', "HQ9_VENTO_2026\\nfoo", '"]'],
    ['{"a":1 "b":"TOKEN_ENV: ', "HQ9_VENTO_2026\\nfoo", '"}'],
    ['[1, "TOKEN_ENV: ', "HQ9_VENTO_2026\\nfoo", '" x]'],
    ['["TOKEN_ENV: ', "HQ9_VENTO_2026\\nfoo", ""],
    ['{"a":1:"TOKEN_ENV: ', "HQ9_VENTO_2026\\nfoo", '"}'],
  ])("removes after %j what only looks like the name of a variable", (before, secret, after) => {
    NodeAssert.equal(redact(before + secret + after), before + MARK + after);
  });

  // The quotes of the path are closed, so the ones in the value are not the end of a text of JSON.
  it.each([
    ['Set-Item -Path "Env:SENHA" -Value \'', 'laranja47", {violaforte'],
    ['Set-Item -Path "Env:SENHA" -Value \'', 'laranja 47", "viola forte'],
    ['curl -H "X: 1" -u \'ana:', 'laranja47", [violaforte'],
    ['echo "a"; SENHA=\'', "laranja 'mar\", {viola"],
    ['echo "a"; app --password \'', "laranja 'mar\"}"],
  ])("removes up to the end of the line a value cut after %j", (before, secret) => {
    NodeAssert.equal(redact(before + secret), before + MARK);
    for (const layers of [1, 2]) {
      const text = (value: string) => nested({ linha: before + value, nome: "Ana" }, layers);
      NodeAssert.equal(redact(text(secret)), text(MARK));
    }
  });

  // Each field of JSON is a text of its own, so no value goes on in the next one.
  const FIELDS = [
    (...fields: Array<string>) => JSON.stringify(fields),
    (...fields: Array<string>) => JSON.stringify(fields, null, 2),
    (...fields: Array<string>) => JSON.stringify({ ...fields, n: 5 }),
    (...fields: Array<string>) => JSON.stringify({ campos: { ...fields }, nome: "Ana" }, null, 2),
    (...fields: Array<string>) => JSON.stringify([JSON.stringify(fields), "fim"]),
    (...fields: Array<string>) =>
      JSON.stringify({ a: JSON.stringify([JSON.stringify({ ...fields, nome: "Ana" })]) }),
  ];

  it.each([
    ["senha: 'segredo cortado", "copo d'água", `senha: '${MARK}`],
    ["senha: `segredo cortado", "fim`", `senha: \`${MARK}`],
    ['senha: "segredo cortado', 'Medida de 5" x', `senha: "${MARK}`],
    ["senha: “segredo cortado", "outro campo", `senha: “${MARK}`],
    ["senha: “segredo cortado", "ele disse fim”", `senha: “${MARK}`],
    ["senha: «segredo cortado", "fim»", `senha: «${MARK}`],
    ["API_KEY='segredo cortado", "copo d'água", `API_KEY='${MARK}`],
    ["veracrypt /p 'segredo cortado", "copo d'água", `veracrypt /p '${MARK}`],
    ["curl -u 'ana:segredo cortado", "copo d'água", `curl -u 'ana:${MARK}`],
    ["Set-Item Env:SENHA 'segredo cortado", "copo d'água", `Set-Item Env:SENHA '${MARK}`],
    ["Set-Item Env:SENHA “segredo cortado", "ele disse fim”", `Set-Item Env:SENHA “${MARK}`],
    ["ConvertTo-SecureString 'segredo", "it's ok", `ConvertTo-SecureString '${MARK}`],
    ['Cookie: a="x', "outro campo", `Cookie: ${MARK}`],
    ["Cookie: a=b; c=", "<", `Cookie: ${MARK}`],
    ["senha: |\n  vento azul", "copo d'água", `senha: |\n  ${MARK}`],
  ])("removes %j up to the end of its field", (field, next, expected) => {
    for (const write of FIELDS) NodeAssert.equal(redact(write(field, next)), write(expected, next));
  });

  it.each([
    ["nota 'x", "segredo' | ConvertTo-SecureString"],
    ["'vento brando' | # nota", "ConvertTo-SecureString -AsPlainText"],
    ["curl -u “it's ok", "»nota: x"],
    ["curl -u ", "::x"],
    ["usei o veracrypt ontem", "rode cmd /p arquivo"],
    ["senha: | # nota", "  vento azul"],
    ["Cookie: a=", "<"],
    ["nota.", " | Set-Item Env:SENHA"],
    ["use `x`", " | ConvertTo-SecureString"],
    ["Set-Item Env:SENHA (Read-Host", "senha) vento47"],
    ["veracrypt <# nota", "#> /p vento"],
  ])("does not read %j and %j as one text", (field, next) => {
    for (const write of FIELDS) NodeAssert.equal(redact(write(field, next)), write(field, next));
  });

  it.each([
    ["nota 'x", "SENHA=' vento brando'", `SENHA='${MARK}'`],
    ["‘nota", "senha: ’ vento brando", `senha: ’${MARK}`],
    ["curl nota", "curl -u ana:vento47", `curl -u ana:${MARK}`],
    ["usei o veracrypt ontem", "veracrypt 'x /p vento", `veracrypt 'x /p ${MARK}`],
    ["curl nota ’", "curl -u ana:vento47", `curl -u ana:${MARK}`],
    ["veracrypt ’", "veracrypt /p vento /p brando", `veracrypt /p ${MARK} /p ${MARK}`],
    ["senha: | # nota", "senha: |\n  vento azul", `senha: |\n  ${MARK}`],
    ["senha: ", "senha: ventoazul47", `senha: ${MARK}`],
    ["Set-Cookie: a=", "Cookie: a=vento", `Cookie: ${MARK}`],
  ])("after the field %j still removes the value from %j", (field, next, expected) => {
    for (const write of FIELDS)
      NodeAssert.equal(redact(write(field, next)), write(field, expected));
  });

  it.each(["app --password", "use --passphrase", "gpg '--passphrase'"])(
    "keeps the name of the field after one that ends with %j",
    (field) => {
      const object = { comando: field, nome: "Ana Lima" };
      for (const layers of [0, 1, 2]) {
        NodeAssert.equal(redact(nested(object, layers)), nested(object, layers));
        const text = nested({ linha: JSON.stringify(object, null, 2) }, layers);
        NodeAssert.equal(redact(text), text);
      }
      const written = JSON.stringify(object, null, 2);
      NodeAssert.equal(redact(written), written);
      NodeAssert.equal(redact(written.replaceAll('"', "'")), written.replaceAll('"', "'"));
    },
  );

  // The backslashes that JSON needs for a quote are not a part of the value, so they do not count.
  it.each([
    "senha: 1234567",
    'senha: "1234567"',
    'rode "senha: 1234567" ok',
    'token="1234567"',
    '"senha":"1234567"',
    "'senha: 12345\\'",
    'x "senha: 12345\\" y',
    'senha: 1234567" ok',
    "app --password=1234567",
    "t3_session=1234567",
    "senha: 12345\\",
  ])("keeps in JSON the short value of %j", (field) => {
    NodeAssert.equal(redact(field), field);
    for (const write of FIELDS)
      NodeAssert.equal(redact(write(field, "Ana Lima")), write(field, "Ana Lima"));
    const code = `f(${JSON.stringify(field)}, 5)`;
    NodeAssert.equal(redact(code), code);
  });

  // In code, nothing proves how many strings the value is in.
  it.each([
    ["senha: vento47\\", "senha: 1234567"],
    ["senha: vento47\\", "senha: abc12\\"],
    ['token="vento47\\"', 'token="1234567"'],
    ["token='vento47\\'", "token='1234567'"],
  ])("tells in code the length of %j from the one of %j", (long, short) => {
    const inCode = [
      (value: string) => `f(${JSON.stringify(value)}, 5)`,
      (value: string) => `f(${JSON.stringify(JSON.stringify([value, "Ana Lima"]))}, 5)`,
    ];
    for (const write of inCode) {
      NodeAssert.ok(!redact(write(long)).includes("vento47"), write(long));
      NodeAssert.equal(redact(write(short)), write(short));
    }
  });

  // What JSON writes for one character is one character of the value, wherever it is.
  it.each([
    "senha: a\\34567",
    'senha: "a\\34567"',
    'senha: "a\\3 456"',
    "senha: \\\\34567",
    "t3_session=a\\34567",
    "app --password a\\34567",
    "$s = ConvertTo-SecureString a\\34567 -AsPlainText -Force",
  ])("counts in JSON each escape in %j as one character", (field) => {
    NodeAssert.equal(redact(field), field);
    const long = field.replace("456", "vento");
    NodeAssert.ok(!redact(long).includes("vento"));
    for (const write of FIELDS) {
      NodeAssert.equal(redact(write(field, "Ana Lima")), write(field, "Ana Lima"));
      NodeAssert.ok(!redact(write(long, "Ana Lima")).includes("vento"));
    }
    const unicode = JSON.stringify([field]).replace("5", "\\u0035");
    NodeAssert.equal(redact(unicode), unicode);
  });

  it.each([
    "senha:",
    "SENHA =",
    "token: ",
    "t3_session=",
    "x app --password=",
    "x app --password ",
  ])("does not count in JSON the tab between %j and the value", (name) => {
    for (const blank of ["\t", "\t\t", " \t"])
      for (const write of FIELDS) {
        const text = write(`Nota. ${name}${blank}1234567`, "Ana Lima");
        NodeAssert.equal(redact(text), text);
        NodeAssert.ok(!redact(text.replace("1234567", "vento471")).includes("vento"));
        const coded = write(`Nota. ${name}~1234567`).replace("~", "\\u0020");
        NodeAssert.equal(redact(coded), coded);
      }
  });

  it.each([
    "senha: ve\\to47\\",
    "senha: vento47\\",
    'x SENHA="vnto47\\\\" x',
    "senha: 'vnto47\\\\' x",
    'x "senha: vnto47\\\\" y',
    "app --password ve\\to47\\",
    "app --password vento47\\",
    "$s = ConvertTo-SecureString ve\\to47\\",
  ])("counts in JSON the backslash that ends %j", (field) => {
    for (const write of FIELDS) NodeAssert.ok(!redact(write(field, "Ana Lima")).includes("to47"));
    const short = field.replace("to", "");
    for (const write of FIELDS)
      NodeAssert.equal(redact(write(short, "Ana Lima")), write(short, "Ana Lima"));
  });

  it("keeps in JSON a short word whose last backslash escapes a quote", () => {
    for (const text of ['app --password 1234567\\" x', 'senha do cofre: 1234567\\"'])
      for (const write of [(value: string) => value, ...FIELDS.slice(0, 5)])
        NodeAssert.equal(redact(write(text)), write(text));
  });

  it("counts in JSON the tab that a quoted value starts with", () => {
    for (const name of ["password=", "senha: ", "x SENHA = ", "x app --password ", "t3_session="])
      for (const [open, close] of ['""', "''", "“”", "«»"])
        for (const write of FIELDS) {
          const text = write(`Nota. ${name}${open}\tvento47${close} fim`, "Ana Lima");
          NodeAssert.ok(!redact(text).includes("vento47"), text);
        }
    for (const phrase of ['"\tven to4"', "“\tven to4”", "«\tven to4»"])
      for (const write of FIELDS)
        NodeAssert.ok(!redact(write(`Nota. senha: ${phrase}`, "Ana Lima")).includes("to4"));
  });

  it("reads only once what comes before the values of one string", () => {
    for (const unit of ["token=abc123' ", "senha: abc12` ", "a:1'", "senha:1\\\\'"])
      for (const first of ['x "', 'f("[\\"', '["']) readsInTime(unit, '"', first);
  });

  // In code, nothing proves how the backslashes before what is not a quote are written.
  it.each([
    ["token=vento1\\\\", " --x"],
    ["token=vento1\\", " --x"],
    ["token=vento1\\\\", ""],
    ["senha: vento47\\", '" --x'],
    ["token=vento1\\\\", "' --x"],
    ['x "token=vento47\\', '" y'],
    ['x "token=vento1\\\\', '" y'],
  ])("removes in code the value of %j before %j", (value, after) => {
    const code = `f(${JSON.stringify(value + after)}, 5)`;
    NodeAssert.ok(!redact(code).includes("vento"), code);
  });

  it("counts out of a string each backslash before a quote", () => {
    NodeAssert.equal(redact('token=vento1\\\\" fim'), `token=${MARK}\\\\" fim`);
  });

  it("keeps in code a short value before a quote of the text around it", () => {
    const inJson = [
      'senha: 1234567"',
      'senha: 1234567" y',
      "senha: abc12\\\\",
      "senha: 123456\\",
      "senha: 123456\\'",
    ];
    const texts = [
      'x "senha: 1234567" y',
      '["x \\"senha: 1234567\\" y"]',
      ...inJson.map((text) => JSON.stringify([text, "Ana"])),
      ...inJson.map((text) => JSON.stringify(["Ana", text], null, 2)),
      ...inJson.map((nota) => JSON.stringify({ nota })),
      "x senha: 123456\\' y",
      '{"a" : "senha: 1234567\\""}',
      '{"a"\n: "senha: 123456\\\\"}',
    ];
    for (const text of texts) {
      const code = `f(${JSON.stringify(text)}, 5)`;
      NodeAssert.equal(redact(code), code);
    }
  });

  it("tells the length of a quoted value from its last quote", () => {
    NodeAssert.equal(redact('API_KEY += "ab;cdefg"'), `API_KEY += "${MARK}"`);
    NodeAssert.equal(redact('API_KEY += "ab;cde"'), 'API_KEY += "ab;cde"');
  });

  // The quote around the field seems to open the value that lacks its own.
  it("keeps the JSON around a value that lost its first quote", () => {
    const command = " | ConvertTo-SecureString -AsPlainText -Force";
    for (const write of FIELDS)
      NodeAssert.equal(
        redact(write('nota "x', `segredo"${command}`)),
        write('nota "x', MARK + command),
      );
  });

  it("takes as one text what JSON cannot have, such as a tab in a string", () => {
    const text = (value: string) => `["\tsenha: '${value}'"]`;
    NodeAssert.equal(redact(text('segredo", "brando azul')), text(MARK));
  });

  // Here the quotes around the text are of a function, so nothing proves that it has JSON.
  it("keeps what comes after the name of a secret in a text of a function", () => {
    const list = JSON.stringify(["nota\nsenha: ", "Ana Lima"]);
    const text = `f(${JSON.stringify(list)}, 5, 1)`;
    NodeAssert.equal(redact(text), text);
  });

  // As in T5. The value can end with a backslash, and nothing tells it from the escape of a quote.
  it.each([
    ["app --password=", "vento47\\", ""],
    ["senha: ", "vento47\\", ""],
    ["API_KEY=", "vento47\\", ""],
    ["t3_session=", "Vento47\\", ""],
    ['token="', "vento47\\", '" --x'],
    ['token: "', "vento47;\\", '" --x'],
    ["?token='", "vento47\\", "'\nfim"],
  ])("removes after %j the value %j", (before, value, after) => {
    for (const write of FIELDS) {
      const text = redact(write(before + value + after, "Ana Lima"));
      NodeAssert.ok(!/vento47/i.test(text) && text.includes("Ana Lima"), text);
    }
    NodeAssert.ok(!/vento47/i.test(redact(before + value + after)));
    // Where the field ends, the backslash can only be a part of the value.
    const [read, name] = JSON.parse(redact(JSON.stringify([before + value + after, "Ana Lima"])));
    const rest = after === "" ? read : read.replace(/\\(?=["'])/, "");
    NodeAssert.deepEqual([rest, name], [before + MARK + after, "Ana Lima"]);
  });
  it.each(["SENHA=", "senha: "])(
    "does not take the escape of a quote after %j as a value",
    (end) => {
      NodeAssert.deepEqual(findResidualSecrets(`${end}${"\\".repeat(20)}"`), []);
    },
  );

  it("removes a password in quotes before a colon, which is no name of a field", () => {
    const text = (value: string) => `rode app --password "${value}": depois veja, "nome" : 5`;
    NodeAssert.equal(redact(text("laranja47")), text(MARK));
    for (const blank of ["", " ", "\t", "\n", "\r\n  "]) {
      const object = `{"comando":"app --password",${blank}"nome"${blank}:${blank}"Ana Lima"}`;
      for (const text of [object, JSON.stringify(object), JSON.stringify([JSON.stringify(object)])])
        NodeAssert.equal(redact(text), text);
    }
  });

  it("keeps the name of a field however JSON writes the blank after it", () => {
    for (const [blank, written] of [
      ["\t", "\\u0009"],
      ["\n", "\\u000a"],
      [" ", "\\u0020"],
    ] as const) {
      const object = `{"comando":"app --password","nome"${blank}:"Ana Lima"}`;
      const inside = JSON.stringify([object]).replace(
        `nome\\"${JSON.stringify(blank).slice(1, -1)}:`,
        `nome\\"${written}:`,
      );
      NodeAssert.ok(inside.includes(written));
      for (const text of [inside, JSON.stringify({ a: inside })])
        NodeAssert.equal(redact(text), text);
    }
    const object = JSON.stringify(['{"comando":"app --password","nome" :"Ana Lima"}']);
    for (const [sign, written] of [
      [" :", " \\u003a"],
      ['nome\\"', "nome\\u0022"],
    ] as const) {
      const text = object.replace(sign, written);
      NodeAssert.notEqual(text, object);
      NodeAssert.equal(redact(text), text);
    }
    const list = JSON.stringify([JSON.stringify(["app --password", "laranja47"])]);
    NodeAssert.ok(!redact(list).includes("laranja47"));
  });

  it("keeps in code the name of a field with a line after it", () => {
    const object = '{"comando":"app --password","nome"\n:"Ana Lima"}';
    const code = `f(${JSON.stringify(object)}, 5)`;
    for (const blank of ["\\n", "\\u0009", "\\u000A"]) {
      const text = code.replace('\\"\\n:', `\\"${blank}:`);
      NodeAssert.equal(redact(text), text);
    }
  });

  it("removes a whole password that has a sign after what looks like a tab", () => {
    const text = (value: string) => `app --password ${value} --x`;
    NodeAssert.equal(redact(text("vento\\teste;azul47")), text(MARK));
  });

  // In PowerShell the quote after a grave accent does not end the line, although JSON has none.
  it.each([
    ['curl.exe -u `\n"ana:', "https://exemplo.invalid"],
    ['veracrypt.exe /p `\n"', "/q"],
    ['gpg --passphrase `\r\n"', "-c"],
    ['gpg `\n  "--passphrase=', "-c"],
    ['Set-Item Env:SENHA `\n"', "-Force"],
    ['ConvertTo-SecureString (\n"', "-AsPlainText"],
    ['$env:SENHA =\n"', "# fim"],
  ])("removes after %j a value with a quote that a grave accent escapes", (before, after) => {
    const text = (value: string) => `${before}${value}" ${after}`;
    NodeAssert.equal(redact(text('laranja47`"\nviolaforte')), text(MARK));
  });

  // The first line of the value, or what comes before the command, is like JSON.
  it.each([
    ['"', 'vento`"\nbrando', '" | ConvertTo-SecureString -AsPlainText -Force'],
    ['"', 'vento`"\nbrando`"\nazul', '" |\nConvertTo-SecureString -AsPlainText'],
    ['"', "vento brando", '"\n| ConvertTo-SecureString -AsPlainText -Force'],
    ['ConvertTo-SecureString `\n"', 'vento`"\nbrando', '" -AsPlainText -Force'],
    [
      `curl.exe\t--data '{"k": 1}' --data="; -u a:$x"\t--proxy-user\t'ana:`,
      "vento | brando azul",
      `'\t-F x="texto -u a:$c"`,
    ],
  ])("removes from the lines after %j a value like JSON", (before, value, after) => {
    NodeAssert.equal(redact(before + value + after), before + MARK + after);
  });

  // JSON writes a backslash as two, which seem to be the escape of the quote after them.
  it.each(["setx SENHA \\", "veracrypt /p \\", "app --password \\", "ConvertTo-SecureString \\"])(
    "keeps the field after %j",
    (field) => {
      const text = JSON.stringify([field, "Ana Lima"]);
      for (const written of [text, JSON.stringify([text])])
        NodeAssert.equal(redact(written), written);
    },
  );

  it("tells the indentation of a name in quotes", () => {
    const block = (value: string) => `cofre:\n  "senha": |2\n    ${value}\n  nota: fim`;
    NodeAssert.equal(redact(block("vento azul")), block(MARK));
  });

  // Many backslashes can also be the start of what JSON writes for only one character.
  it.each(["veracrypt /p fim\\'", "setx SENHA vento\\'", 'Cookie: a="b\\', "Cookie: \t(a=b"])(
    "keeps the JSON around what remains of %j",
    (field) => {
      let written = JSON.stringify([field, "it's ok"]);
      for (let layers = 1; layers <= 3; layers += 1) {
        const read: Array<unknown> = [redact(written)];
        for (let layer = 1; layer <= layers; layer += 1)
          NodeAssert.doesNotThrow(() => read.push(...JSON.parse(String(read.shift()))));
        const [value, next] = read.map(String);
        NodeAssert.ok(value?.includes(MARK) && !/fim|vento|a=/.test(value));
        NodeAssert.equal(next, "it's ok");
        written = JSON.stringify([written]);
      }
    },
  );

  // The quote right after the name ends the text around it, and what comes next is no secret.
  it.each([
    "senha: ",
    "senha:",
    "SENHA=",
    "SENHA= ",
    "API_KEY: ",
    "Senha do cofre: ",
    "SENHA='",
    "senha: '",
    "$env:SENHA = ",
    "docker run -e SENHA=",
    "set SENHA=",
    "setx SENHA ",
    "set -x SENHA ",
    "Set-Item Env:SENHA ",
    "ConvertTo-SecureString ",
    "ConvertTo-SecureString -String ",
    "app --password ",
    "app --password=",
    "openssl enc -k ",
    "veracrypt /p ",
    "veracrypt /v a.hc /password ",
    "curl -u ",
    "curl -u ana:",
    "Cookie: ",
    "Set-Cookie: a=",
    "Bearer ",
    "Authorization: Bearer ",
    "Server=h;Password=",
  ])("keeps the fields after one that ends with %j", (end) => {
    for (const field of [end, `passo 1\n${end}`]) {
      for (const write of FIELDS) {
        const text = write(field, "Ana Lima", "x");
        NodeAssert.equal(redact(text), text);
      }
      for (const text of [
        JSON.stringify({ alvo: { linha: field }, nome: "Ana Lima" }),
        JSON.stringify([{ linha: [field, 5] }, { nome: "Ana Lima" }]),
        JSON.stringify([JSON.stringify({ alvo: { linha: field }, nome: "Ana Lima" }), "fim"]),
      ])
        NodeAssert.equal(redact(text), text);
    }
  });

  // The table in the manual, `docs/internals/22_hermes-manual-pessoal.md`. Each row tells whether a
  // word of letters, a word with a digit, a quoted word, a quoted phrase, a quoted instruction, a
  // phrase, a short word, and a quoted short word are hidden.
  it.each([
    ["SENHA=", "yes yes yes yes yes no no no"],
    ["API_KEY = ", "yes yes yes yes yes no no no"],
    ["SENHA ?= ", "yes yes yes yes yes no no no"],
    ["API_KEY += ", "yes yes yes yes yes no no no"],
    ["export TOKEN=", "yes yes yes yes yes no no no"],
    ["$env:API_KEY = ", "yes yes yes yes yes no no no"],
    ["SENHA: ", "no yes yes yes yes no no no"],
    ["API_KEY: ", "no yes yes yes yes no no no"],
    ["DB_PASSWORD_PROD: ", "no yes yes yes yes no no no"],
    ["SECRET_KEY_BASE: ", "no yes yes yes yes no no no"],
    ["SENHA_DO_BANCO=", "yes yes yes yes yes no no no"],
    ["senha: ", "no yes yes yes no no no no"],
    ["Senha: ", "no yes yes yes no no no no"],
    ["password = ", "no yes yes yes no no no no"],
    ["token: ", "no yes yes no no no no no"],
    ["Token: ", "no yes yes no no no no no"],
    ["api_key=", "no yes yes no no no no no"],
    ["client_secret = ", "no yes yes no no no no no"],
    ['app "SENHA=', "yes yes yes yes yes yes yes no"],
    ['app "API_KEY=', "yes yes yes yes yes yes yes no"],
    ['app "senha=', "yes yes yes yes no yes yes no"],
    ['app "password=', "yes yes yes yes no yes yes no"],
    ['app "--password=', "yes yes yes yes yes yes yes yes"],
    ["--password ", "no yes yes yes yes no no yes"],
    ["--password=", "no yes yes yes yes no no yes"],
    ["--token ", "no yes yes yes yes no no yes"],
    ["--token=", "no yes yes yes yes no no yes"],
    ["--api-key ", "no yes yes yes yes no no yes"],
    ["--api-key=", "no yes yes yes yes no no yes"],
    ["set SENHA=", "yes yes yes yes yes yes no yes"],
    ["setx api_key ", "yes yes yes yes yes no yes yes"],
    ["Set-Item Env:SENHA ", "yes yes yes yes yes yes yes yes"],
  ])("hides after %j what the manual tells", (before, hidden) => {
    const values = [
      "ventoazul",
      "ventoazul47",
      '"ventoazul"',
      '"vento brando azul"',
      '"Digite a senha vento"',
      "vento brando azul",
      "vento4",
      '"vento4"',
    ];
    const inJson = (line: string) => JSON.stringify({ linha: `rode ${line}`, nome: "Ana Lima" });
    for (const written of [String, inJson]) {
      const read = values.map((value) =>
        /vento|azul/.test(redact(written(before + value))) ? "no" : "yes",
      );
      NodeAssert.equal(read.join(" "), hidden);
    }
  });

  it.each(['password="abc4"', "Password='abc4'", 'Server=x; password="abc4"'])(
    "removes a short password from the connection string %s",
    (text) => {
      NodeAssert.equal(redact(text), text.replace("abc4", MARK));
      NodeAssert.equal(redact(`rode app ${text}`).includes("abc4"), !text.includes(";"));
    },
  );

  const ORDINARY = [
    "setx MAX_TOKENS 40960000",
    'if (process.env["API_KEY"] === "um texto comum") sair();',
    "setx TOKENIZERS_PARALLELISM desativado",
    'const INVALID_TOKEN = "O texto que aparece na tela";',
    'if (API_KEY === "um texto comum") sair();',
    'if (process.env.API_KEY === "um texto comum" || x) sair();',
    "setx TOKEN_COUNT 40960000",
    "TOKEN_COUNT=40960000",
    "MAX_TOKENS: 40960000",
    "const nomes = { TOKEN_ENV: APP_2_MCP_TOKEN_ENV, OUTRO: 1 };",
    "**Token count:** 40960000",
    "A senha vence em: 2026-12-28",
    "A senha vence em: 28/12/2026 10h",
    "A senha vence em: 2026-12-28T19:00:00Z",
    "A senha vence em: 2026-12-28T19:00:00.000-03:00, no cofre",
    "A senha vence em: 28.12.2026.",
    JSON.stringify({ linha: "A senha vence em: 28/12/2026\nTrocar antes", nome: "Ana Lima" }),
    "piConfig = {\n  TOKEN_ENV: T3_MCP_BEARER_ENV,\n  MODO: 1 };",
    JSON.stringify({ linha: "TOKEN_ENV: T3_MCP_BEARER_ENV" }),
    JSON.stringify({ linha: "TOKEN_ENV: T3_MCP_BEARER_ENV\nMODO: 1" }),
    JSON.stringify({ linha: "TOKEN_ENV: T3_MCP_BEARER_ENV\r\nMODO: 1" }),
    JSON.stringify({ linha: "TOKEN_ENV: T3_MCP_BEARER_ENV\tMODO: 1" }),
    JSON.stringify({ nota: 'Monitor de 5"', linha: "TOKEN_ENV: T3_MCP_BEARER_ENV\nMODO: 1" }),
    JSON.stringify({ nota: '" abc', linha: "TOKEN_ENV: T3_MCP_BEARER_ENV\nMODO: 1" }),
    JSON.stringify({ nota: '{"a":"b"}', linha: "TOKEN_ENV: T3_MCP_BEARER_ENV\nMODO: 1" }),
    JSON.stringify({ linha: 'Monitor de 5" TOKEN_ENV: T3_MCP_BEARER_ENV\nMODO: 1' }),
    JSON.stringify({ linha: 'C:\\" TOKEN_ENV: T3_MCP_BEARER_ENV\nMODO: 1' }),
    JSON.stringify({ linha: '5"\nAspa dupla: "\nTOKEN_ENV: T3_MCP_BEARER_ENV\nMODO: 1' }),
    JSON.stringify({ linha: '" abc\nA senha vence em: 28/12/2026\nMODO: 1' }),
    JSON.stringify({ linha: '{"a":"b\nTOKEN_ENV: T3_MCP_BEARER_ENV\nMODO: 1' }),
    JSON.stringify({ n: 1, linhas: ["a", "TOKEN_ENV: T3_MCP_BEARER_ENV\nMODO: 1"] }),
    '{"nota":"5\\"","linha":"TOKEN_ENV: T3_MCP_BEARER_ENV\\nMODO: 1\\',
    JSON.stringify({ n: 1, linha: "TOKEN_ENV: T3_MCP_BEARER_ENV\nMODO: 1" }),
    ...[0, -1.5e-7, false, null, [], {}, "a", ["b"], { c: 1 }].flatMap((item) => [
      JSON.stringify([item, "TOKEN_ENV: T3_MCP_BEARER_ENV\nMODO: 1", item, "fim"]),
      JSON.stringify({ item, linha: "A senha vence em: 28/12/2026\nMODO: 1" }),
    ]),
    `Resposta: ${JSON.stringify([1, "TOKEN_ENV: T3_MCP_BEARER_ENV\nMODO: 1"])} e fim`,
    '{"nota":[1,"TOKEN_ENV: T3_MCP_BEARER_ENV\\nMODO: 1',
    '1, "linha": "TOKEN_ENV: T3_MCP_BEARER_ENV\\nMODO: 1"',
    '{"a" x, "linha": "TOKEN_ENV: T3_MCP_BEARER_ENV\\nMODO: 1"}',
    '{"nota":"cortada\n{"linha":"TOKEN_ENV: T3_MCP_BEARER_ENV\\nMODO: 1"}',
    '"exemplo"\n"TOKEN_ENV: T3_MCP_BEARER_ENV\\nMODO: 1"\r\n"fim"',
    '```json\n"TOKEN_ENV: T3_MCP_BEARER_ENV\\nMODO: 1"\n```',
    'Monitor de 5" {"linha":"TOKEN_ENV: T3_MCP_BEARER_ENV\\nMODO: 1"}',
    '{"nota":"5\\"","linha":"A senha vence em: 28/12/2026\\nMODO: \\u00e\nfim',
    JSON.stringify(JSON.stringify("TOKEN_ENV: T3_MCP_BEARER_ENV\nMODO: 1")),
    ...[0, 1, 2].map((layers) =>
      Array.from({ length: layers }).reduce<string>(
        (text) => JSON.stringify(text),
        JSON.stringify({ linha: "TOKEN_ENV: T3_MCP_BEARER_ENV\nMODO: 1" }, null, 2),
      ),
    ),
    JSON.stringify({ nota: 'Monitor de 5"', linha: "A senha vence em: 28/12/2026\nMODO: 1" }),
    JSON.stringify(JSON.stringify({ nota: "passo 1\nsenha: ", nome: "Ana Lima" })),
    JSON.stringify(
      JSON.stringify({ nota: "\\u0022", linha: "TOKEN_ENV: T3_MCP_BEARER_ENV\nMODO: 1" }),
    ),
    ...["22", "5c\\u005c", "5c\\u0022", `e9${"\\u00e9".repeat(20)}`].map((code) =>
      JSON.stringify({ l: `{"\\u006eota":"\\u00${code}","linha":"TOKEN_ENV: T3_ENV\\nMODO: 1"}` }),
    ),
    '{"l":"{\\u0022linha\\u0022:\\u0022ok TOKEN_ENV: T3_MCP_BEARER_ENV\\\\nMODO: 1\\u0022}"}',
    JSON.stringify(JSON.stringify(JSON.stringify({ nota: "passo 1\nsenha: ", nome: "Ana" }))),
    JSON.stringify(JSON.stringify({ linha: "TOKEN_ENV: T3_MCP_BEARER_ENV\nMODO: 1" })),
    "Regras de senha da empresa: https://x.test/v2/regras",
    "Regras de senha da empresa: HTTPS://x.test/v2/regras",
    "Regras de senha da empresa: https://[2001:db8::1]/v2/regras",
    "**Senha:** laranja firme",
    "items.map((password) => sha256sum(password))",
    "password += proximaParte2;",
    "Se a senha mudar: ventoazul",
    "TOKEN_LIMIT: 40960000",
    'const TOKEN_MODES = ["disabled", "optional", "required"];',
    "TOKEN_MODES = ['disabled',\n  'optional']",
    'TOKEN_MODES=("disabled" "optional")',
    'export MAX_TOKEN_LENGTH="40960000"',
    'function f(senha: string, nome = "Ana Maria Lima") {}',
    'export API_KEY="..."',
    'const env = { API_KEY: "token" };',
    'process.env.API_KEY = "curta";',
    "Set-Item Env:TOKEN_LIMIT 40960000",
    'process.env["TOKEN_TYPE"] = "Bearer comum";',
    '{"name":"MAX_TOKEN_COUNT","value":"40960000","nome":"Ana Lima"}',
    'TOKEN_LABEL="O texto que aparece na tela"',
    'const PASSWORD_ERROR_MESSAGE = "O texto que aparece na tela";',
    'SENHA_INVALIDA: "O texto que aparece na tela"',
    'const TOKEN_EXPIRED = "O texto que aparece na tela";',
    "app --secret-key recebe a chave",
    "app --max-tokens 40960000 --tokenizer modelo47grande",
    'app.option("--token", "o texto que descreve")',
    'expect(texto).toBe("token=um texto comum")',
    'campo("token", "o texto do campo da senha")',
    '{"name":"token_type","value":"um texto comum"}',
    'curl -d "it\'s -u a" -H "Hora: 10" https://x.test',
    "ConvertTo-SecureString converte o texto com -AsPlainText",
    "ConvertTo-SecureString converte textos",
    "ConvertTo-SecureString -AsPlainText recebe um texto comum",
    'veracrypt /volume x.hc /password "$senha"',
    'curl -u "ana:$SENHA" https://x.test',
    'curl -u "$USER:$SENHA" https://x.test',
    'curl -u "$env:CREDENCIAL" -H "Hora: 10 horas" https://x.test',
    "curl -u ${env:CREDENCIAL} https://x.test:8080/caminho",
    "curl -u <usuario>:<senha> https://x.test",
    '"texto comum aqui" | Set-Item -Path C:/tmp -Value "Use Env:SENHA no terminal"',
    '"texto comum aqui" | Set-Item -Path C:/tmp; dir Env:SENHA',
    "Set-Item -Path C:/tmp -Value “Env:SENHA”",
    "o “ConvertTo-SecureString” – e não outro – converte o ‘texto comum’ do operador",
    'curl -u "ana: $SENHA" https://x.test',
    'veracrypt /volume x.hc /password " $senha"',
    JSON.stringify({ linha: 'curl -u "ana:\t$SENHA" https://x.test' }),
    JSON.stringify({ linha: 'senha: "\t$SENHA do cofre"' }),
    JSON.stringify(JSON.stringify({ linha: 'veracrypt /p "\t$SENHA"' })),
    'password: "\n\nOutro texto com "aspas" depois',
    "senha: “Digite a senha do volume”",
    "senha: “”, nome: “Ana Maria Lima”",
    'Senha do volume: "Informe a senha do volume"',
    'setx HERMES_BACKUP_PASSPHRASE "$frase"',
    'gpg --passphrase "$FRASE" -c x',
    "ConvertTo-SecureString $texto -AsPlainText",
    'function f(senha, nome) { return "texto comum aqui"; }',
    'O campo de senha aceita texto. O aviso é: "Texto comum aqui"',
    "set PASSWORD=%1",
    "setx SENHA %1",
    'read -rs -p "Senha: " HERMES_BACKUP_PASSPHRASE',
    'Read-Host "Senha: " -AsSecureString',
    'Read-Host " Senha: " -AsSecureString',
    'read -rs -p " Senha: " HERMES_BACKUP_PASSPHRASE',
    'print("Nome: ", nome); print("Senha: ", texto_que_vem_depois)',
    String.raw`{"linha":"read -p \"Senha: \" HERMES_BACKUP_PASSPHRASE; echo \"pronto agora\""}`,
    'const pergunta = prompt("Senha: "), nome = "Ana Maria Lima";',
    'if (linha.startsWith("sudo --ask-password ")) { modo = "yes"; }',
    '{"name":"requirePassword","value":"never prompt on empty"}',
    "cmd --password required",
    'Set-Item -Path "C:/tmp" -Value "Use Env:SENHA para ler o valor"',
    "read -rs -p 'Manual \\n Senha: ' HERMES_BACKUP_PASSPHRASE",
    '"$frase" | ConvertTo-SecureString -AsPlainText',
    'gpg "--passphrase" "$frase" -c x',
    'const OPTIONS = ["--password", "--user", "--verbose"];',
    'curl -u "Ana Lima:$SENHA" https://x.test',
    'curl -u ":$SENHA" https://x.test',
    "curl --data-raw 'texto com -u' https://x.test/a",
    '${env:SENHA} = "$frase longa"',
    'Set-Item Env:SENHA -Value "$frase" ;Write-Output "texto comum"',
    'Set-Item Env:SENHA (Read-Host "Texto comum")',
    JSON.stringify({ linha: "Set-Item Env:SENHA $frase ", nome: "Ana Maria" }),
    'Set-Item -Path Env:PATH -Value "Env:SENHA"; Write-Output "texto comum"',
    'curl https://x.test -d "texto -u comum"; curl -u "$conta" https://x.test',
    '"texto comum aqui" | Set-Content nota.txt; Set-Item Env:SENHA $frase',
    'Write-Output "texto comum aqui"\nConvertTo-SecureString $frase -AsPlainText',
    '"texto comum aqui" | Out-Null; $frase | ConvertTo-SecureString -AsPlainText',
    "setx SENHA && echo pronto",
    'Set-Item Env:SENHA (Read-Host "Senha dos backups")',
    'curl -s https://x.test\n-u "nome: valor comum aqui"',
    'Set-Item -Path Env:PATH -Value "c:/um caminho qualquer"',
    'Set-Item -Path Env:SENHA -Value "$frase" -Force',
    'O ConvertTo-SecureString recebe um texto, como em "texto comum aqui"',
    'cofre:\n  senha: |\n  nome: "Ana Maria Lima"',
    "“Informe a senha: ” e depois o nome completo da pessoa",
    'if (linha.startsWith("password=")) return linha.slice("password=".length);',
    "testes: pass:123456 fail:0",
    "senha:\n  | string\n  | undefined;",
    'const url = "password=" + encodeURIComponent(texto) + "&modo=1";',
    'const NAMES = ["HERMES_BACKUP_PASSPHRASE", "HERMES_CODE_PACKAGED"];',
    '<input type="password" aria-label="Nome completo da pessoa">',
    '1Password reference like ${{ example: "op://vault/item/field" }}',
    "let a; password=readPassword(b);",
    "A senha: deve ter 16 letras; o token: ver doc 47",
    "Definir passphrase: mínimo de 16 caracteres",
    'senha: "Informe a senha do volume"',
    'senha: "Digite a Senha do volume"',
    'senha: "Digite a SENHA do volume"',
    'senha: "DIGITE A SENHA DO VOLUME"',
    'password: "Type your password here"',
    'senha: "", nome: "Ana Maria Lima"',
    'senha: "<sua senha dos backups>"',
    "password: 'Type your password here'",
    '"senha": "Repita a frase dos backups"',
    "const passphrase = readPassphrase();",
    "$env:HERMES_BACKUP_PASSPHRASE = $frase",
    '$env:HERMES_BACKUP_PASSPHRASE = "$frase"',
    "const HERMES_BACKUP_PASSPHRASE = process.env.HERMES_BACKUP_PASSPHRASE;",
    "veracrypt /volume x.hc /letter H /quit",
    "veracrypt /volume x.hc /password $senha",
    "veracrypt /volume x.hc /password <sua senha>",
    "curl -u ana:$SENHA https://x.test",
    "PWD=/home/ana/projeto1",
    "commit c4338e22aca6b21b15113941fa142614f34ca2f5",
    `sha256 ${HEX.repeat(4)}`,
    "id 2488948f-44f4-443f-9ceb-9b98fe80631b",
    "https://x.test/?signal=abcdefghijklmnopqrst",
    "às 12345678:AAA",
  ];
  it.each(ORDINARY)("keeps: %s", (text) => {
    NodeAssert.equal(redact(text), text);
    NodeAssert.deepEqual(findResidualSecrets(text), []);
  });

  // What the detector cannot know. The notice in the briefing and the manual say the same.
  const LIMITS = [
    ["a secret with no announcement", "wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEYAA"],
    ["a password told in a sentence", "a senha do banco é Abacaxi#2026!"],
    ["a phrase with spaces and no quotes", `passphrase: ${phrase} 47`],
    ["a phrase in a sentence, even with quotes", `a senha é "${phrase}"`],
    ["a phrase between tags", `<senha>${phrase}</senha>`],
    ["a quoted phrase that reads as an instruction", 'senha: "Digite a senha azul forte"'],
    ["a word with no quotes and no digits after a name", "senha: ventobrando"],
    ["a word with no quotes and no digits after an option", "app --password ventobrando"],
    ["the value of a variable in another file", "ENV SENHA ventoazul47"],
    ["the same after the option of a key", "app --token ventobrando"],
    ["a value that a shell puts together", `curl -u "ana:"'${phrase}'`],
    ["a value in the parentheses of another command", `app -Password ("${phrase}")`],
    ["an item of the environment named apart", `New-Item Env: -Name SENHA -Value "${phrase}"`],
    ["personal data, which is no credential", "CPF 123.456.789-09, ana@example.com"],
  ];
  it.each(LIMITS)("does not see: %s", (_name, text) => {
    NodeAssert.deepEqual(findResidualSecrets(text), []);
  });

  it.each([
    'HERMES_BACKUP_PASSPHRASE="a ',
    "senha: 'a ",
    "senha='",
    'senha: "a\\"',
    'senha: \\"a ',
    'senha: \\\\\\"a ',
    "senha: 'a\\\\' ",
    'senha: "a`" ',
    'senha: """',
    "veracrypt /p ",
    "veracrypt ",
    "curl -u a:",
    "curl ",
    "SG.aaaaaaaaaaaaaaaaaaaa",
    "?sig=",
    "Private-Lines: 1\nAAAA\n",
    "123456789",
    ";pwd=",
    `;password=${"a ".repeat(60)}`,
    ';pwd="a ',
    // A quote that a shell or a program escapes, so that no value ends before the last one.
    ";Pwd='a'\\'' ",
    ";Pwd='\\'' abcDEF ",
    "veracrypt /p 'a'\\'' ",
    "senha='a'\\''",
    "senha='$a'\\'' b ",
    'SENHA="a\\" ',
    'senha: "a"" ',
    'senha: "a\n',
    "senha: 'a \"b\n",
    'senha: "\n \n',
    "senha: “a ",
    "senha: ‘a’a ",
    "senha: ‘$a ",
    "senha: ‘digite a senha ",
    "senha: “a\n",
    "senha: 'a\\'\n",
    'senha: "a "b\n',
    "senha = @'\n",
    "setx /a b ",
    'read -p "senha: " ',
    "senha do cofre de ",
    "senha ",
    "--password ",
    "set SENHA=",
    "senha:\n",
    "senha value ",
    "senha: 'a\\\\\\' ",
    'curl -u "a:b ',
    "curl -u 'a\"",
    "curl -u \"a'\\''",
    'curl -u "a\\"b ',
    "--api-key ",
    "veracrypt /p 'a ",
    "veracrypt /p \\\\\\\\\\\\\\",
    "Set-Item `PASSWORD=",
    "ConvertTo-SecureString @'\n",
    "@'\n",
    "'a' | ConvertTo-SecureString ",
    "'a' |\n\n\n ConvertTo-SecureString ",
    "ConvertTo-SecureString 'a\\'' ",
    'ConvertTo-SecureString "a""',
    'ConvertTo-SecureString \\"a ',
    "Set-Item Env:SENHA ",
    "Set-Item Env:SENHA @'\n",
    'Set-Item Env:SENHA "a" -b "c" ',
    'Set-Item "a" ',
    'curl "a" -u ',
    "curl a'b ",
    'veracrypt "a" ',
    "(",
    "Set-Item -a (b ",
    'Set-Item """" ',
    `ConvertTo-SecureString "${'""'.repeat(40)} `,
    "Set-Item ",
    "senha=@'\n",
    "senha: |\n  a\n",
    "glpat-",
    "https://discord.com/api/webhooks/1/",
    "Set-Item\\tx\\t",
    "Set-Item\\t-Foo\\tabc\\t",
    "setx\\tSENHA\\tabc\\t",
    "Set-Item <#",
    "curl\\t-u\\tana:laranja;",
    "curl\\t-u\\tana:laranja\\t-u\\tana:laranja&",
    "\\t-u\\tana:laranja",
    "app\\t--password\\tlaranja47\\t",
    '" <# " | # ',
    "Set-Item <# a #>",
    "app --password a\\ ",
    "setx SENHA a\\\\ ",
    "curl –u “ana:a” ",
    "curl -u ana:a`&",
    "curl -u ana:a\\ ",
    "ConvertTo-SecureString laranja\\t",
    `${JSON.stringify({ l: JSON.stringify([{ nota: "a" }, "Senha do cofre: laranja47", "Cookie: a=abc12345"]) })}\n`,
  ])("reads 120000 characters of %j in less than 500 ms", (unit) => readsInTime(unit));

  // A run of the same character, with no end that the readers look for, after a secret.
  it.each(["\\", '"', "'", "`", " ", "\t", "\n", "\\n", '",', ", ", "* ", "[", "-", "0", "_"])(
    "reads once a run of %j after a password",
    (unit) => {
      readsInTime(unit, "", "Senha do cofre: ventoazul47\n");
      readsInTime(unit, "", `{"linha":"SENHA='vento 'brando `);
    },
  );

  it.each(["\\", '"', "[", '{"a":', '"a",', "0,", "\\u0061", "\n"])(
    "reads once a run of %j in JSON inside JSON",
    (unit) => {
      const line = JSON.stringify("TOKEN_ENV: T3_MCP_BEARER_ENV\nMODO: 1");
      readsInTime(unit, "", `{"linha":${line},"a":`);
      readsInTime(unit, 'X\\"}"}', `{"linha":${line},"a":"{\\"b\\":\\"`);
      readsInTime(
        unit,
        'X\\\\\\"}\\"}"}',
        `{"linha":${line},"a":"{\\"b\\":\\"{\\\\\\"c\\\\\\":\\\\\\"`,
      );
    },
  );

  it.each([
    "curl -u ana:a",
    "curl -u 'ana:a",
    'curl "a',
    "veracrypt /p a",
    "veracrypt /p 'a",
    "veracrypt /v 'a",
    "app --password",
  ])("reads once each field of JSON with %j", (field) => {
    const item = JSON.stringify(field);
    readsInTime(`${item},`, '"fim"]', "[");
    readsInTime(`\n  "a": ${item},`, '"b":"fim"}', "{");
    readsInTime(`${JSON.stringify(item).slice(1, -1)}, `, '1]"]', '["[');
  });

  it("reads two blocks of PowerShell once, however many commands the first one has", () => {
    readsInTime("Set-Item Env:SENHA @'\n", "vento brando\n'@ -ErrorVariable @'\nsaida\n'@");
    readsInTime(`Set-Item Env:SENHA @'\n${"a\n".repeat(40)}'@ -b @"\n${"a\n".repeat(40)}"@\n`);
    readsInTime("Set-Item Env:SENHA @'\nvento\n'@\n$senha = @'\nbrando\n'@\n");
  });

  it("reads the quotes of PowerShell once, however many are doubled", () => {
    readsInTime('""', " | Set-Item Env:SENHA");
    readsInTime("““a ", " | Set-Item Env:SENHA");
    readsInTime('" <# ', `#>${"<# a #>".repeat(1_000)} | Set-Item Env:SENHA`);
    readsInTime("Set-Item <# ", `#>${"<# a #>".repeat(1_000)}`);
    readsInTime('a b""', 'a" "b" | Set-Item Env:SENHA');
    readsInTime("`\n", ' | ConvertTo-SecureString "a b"');
  });

  it.each(["#", "# ", "` ", "( ", "- ", "\\", "\u00a0", "/a "])(
    "reads a short run of %j in one way only",
    (unit) => {
      // Each length can double the time of the one before it, so the first slow one tells.
      for (let count = 8; count <= 80; count += 2) {
        const run = unit.repeat(count);
        const text = `"a b" | ${run}\nx\n"a b" | Set-Item ${run}\nsetx ${run}\ncurl ${run}\n# ConvertTo-SecureString env:SENHA`;
        // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- one way takes far less than 5 ms, and two ways each time take hours.
        const start = performance.now();
        redact(text);
        // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- as above.
        const elapsed = performance.now() - start;
        NodeAssert.ok(elapsed < 150, `${count} times took ${Math.round(elapsed)} ms`);
      }
    },
  );

  function readsInTime(unit: string, last = "", first = ""): void {
    // A small part of the text tells sooner when the time does not follow the length.
    for (const [size, limit] of [
      [BRIEFING_MAX_CHARS / 16, 200],
      [BRIEFING_MAX_CHARS / 4, 300],
      [BRIEFING_MAX_CHARS, 500],
    ] as const) {
      const text = first + unit.repeat(Math.ceil(size / unit.length)) + last;
      // Another program can only make a reading slower, so a slow one is tried again.
      let elapsed = limit;
      for (let attempt = 0; attempt < 3 && elapsed >= limit; attempt += 1) {
        // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- the bound is far above linear work and far below quadratic.
        const start = performance.now();
        redact(text);
        findResidualSecrets(text);
        // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- as above.
        elapsed = performance.now() - start;
        if (elapsed > limit * 4) break;
      }
      NodeAssert.ok(elapsed < limit, `${size} characters took ${Math.round(elapsed)} ms`);
    }
  }
});
