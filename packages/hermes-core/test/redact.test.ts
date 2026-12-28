import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import { BRIEFING_MAX_CHARS } from "../src/briefing.ts";
import { MARK, findResidualSecrets, redact } from "../src/redact.ts";

// Every value is synthetic. The parts are joined here so that no scanner takes one for a leak.
const MIXED = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0";
const HEX = "0123456789abcdef";
const join = (...parts: ReadonlyArray<string>): string => parts.join("");

/** T6, BY-10: the formats that the detector of T5 let through. */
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
    ["a phrase that the end of the text cuts", 'senha: "vento brando az', `senha: "${MARK}`],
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
      `$senha = @'${MARK}'@`,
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
    ["senha => '", "vento brando azul", "'"],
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

  const ORDINARY = [
    'veracrypt /volume x.hc /password "$senha"',
    'curl -u "ana:$SENHA" https://x.test',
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
    "senha do cofre de ",
    "senha ",
    "--password ",
    "set SENHA=",
    "senha:\n",
    "senha value ",
    "senha: 'a\\\\\\' ",
    'curl -u "a:b ',
    "veracrypt /p 'a ",
    "veracrypt /p \\\\\\\\\\\\\\",
    "glpat-",
    "https://discord.com/api/webhooks/1/",
  ])("reads 120000 characters of %j in less than 500 ms", (unit) => {
    const text = unit.repeat(Math.ceil(BRIEFING_MAX_CHARS / unit.length));
    // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- the bound is far above linear work and far below quadratic.
    const start = performance.now();
    redact(text);
    findResidualSecrets(text);
    // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- as above.
    const elapsed = performance.now() - start;
    NodeAssert.ok(elapsed < 500, `took ${Math.round(elapsed)} ms`);
  });
});
