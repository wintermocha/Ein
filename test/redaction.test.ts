import { expect, test } from "bun:test";
import { redactCredentials } from "../src/redaction";

const fake = (prefix: string, length: number) => prefix + "a1B2".repeat(Math.ceil(length / 4)).slice(0, length);

test("redactCredentials masks every supported credential format", () => {
  const secrets = [
    fake("xoxb-", 24),
    fake("xapp-1-", 24),
    fake("sk-", 24),
    fake("sk-ant-api03-", 30),
    fake("sk-proj-", 30),
    fake("ghp_", 20),
    fake("gho_", 20),
    fake("ghu_", 20),
    fake("ghs_", 20),
    fake("ghr_", 20),
    fake("github_pat_", 30),
    fake("AKIA", 16).toUpperCase(),
    fake("AIza", 35),
  ];
  for (const secret of secrets) {
    expect(redactCredentials(`value ${secret} end`)).toBe("value [REDACTED] end");
  }
  expect(redactCredentials(`Authorization: Bearer ${fake("", 24)}`)).toBe("Authorization: Bearer [REDACTED]");
});

test("redactCredentials keeps the key name and masks only the secret value", () => {
  for (const key of ["password", "passwd", "secret", "token", "api_key", "API_KEY", "access_token"]) {
    expect(redactCredentials(`${key}=hunter2fake`)).toBe(`${key}=[REDACTED]`);
  }
  expect(redactCredentials(`{"password": "hunter2fake", "user": "ted"}`)).toBe(`{"password": "[REDACTED]", "user": "ted"}`);
  expect(redactCredentials("DB_PASSWORD=hunter2fake")).toBe("DB_PASSWORD=[REDACTED]");
  expect(redactCredentials("DB_PASSWORD: abc123x")).toBe("DB_PASSWORD: [REDACTED]");
  expect(redactCredentials("secret: 'correct horse battery'")).toBe("secret: '[REDACTED]'");
  expect(redactCredentials("token=correcthorsebatterystaple")).toBe("token=[REDACTED]");
  for (const value of ["hunterfake", "abc", "pass.word", "Secret!"]) {
    expect(redactCredentials(`password=${value}`)).toBe("password=[REDACTED]");
    expect(redactCredentials(`password: ${value}`)).toBe("password: [REDACTED]");
  }
});

test("quoted assignments end only at an unescaped matching delimiter", () => {
  const cases: [string, string][] = [
    [`password="fixture'alpha"`, `password="[REDACTED]"`],
    [`password='fixture"beta'`, `password='[REDACTED]'`],
    [String.raw`password="fixture\"double\\tail"`, `password="[REDACTED]"`],
    [String.raw`password='fixture\'single\\tail'`, `password='[REDACTED]'`],
    [
      String.raw`{"password":"fixture'one\\","user":"keep me","token":'fixture\\\'two'}`,
      `{"password":"[REDACTED]","user":"keep me","token":'[REDACTED]'}`,
    ],
    [
      String.raw`const password: string | undefined = "fixture'one\"two\\"; const token = readToken();`,
      `const password: string | undefined = "[REDACTED]"; const token = readToken();`,
    ],
  ];
  for (const [text, masked] of cases) expect(redactCredentials(text)).toBe(masked);
});

test("colon values keep embedded equals inside the masked field", () => {
  expect(redactCredentials(`password: fixture, label = "keep me"`)).toBe(`password: [REDACTED], label = "keep me"`);
  expect(redactCredentials(`password: abc=def, label = "keep me"`)).toBe(`password: [REDACTED], label = "keep me"`);
  expect(redactCredentials("password: string=fake")).toBe("password: [REDACTED]");
});

test("typed fields and parameter defaults mask the initializer without masking the type", () => {
  for (const input of [
    `password: string | null = "fixture"`,
    `class X { password: MyType = 'fixture' }`,
    `password: string[] = "fixture"`,
    `function login(password: Auth.Key="fixture", user = "keep") {}`,
    `token: Array<string> | undefined = "fixture"`,
    `secret: string | number = 12345`,
  ]) {
    expect(redactCredentials(input)).toBe(input.replace(/fixture|12345/, "[REDACTED]"));
  }
});

test("unterminated quoted assignments mask through the end of the line", () => {
  expect(redactCredentials(`password: ""\nconst label = "keep me";`)).toBe(`password: ""\nconst label = "keep me";`);
  expect(redactCredentials(`password="unfinished`)).toBe(`password="[REDACTED]`);
  expect(redactCredentials("password=\"unfinished\\\nconst label = \"keep me\";"))
    .toBe("password=\"[REDACTED]\nconst label = \"keep me\";");
  expect(redactCredentials("password='unfinished\\'\r\nconst label = 'keep me';"))
    .toBe("password='[REDACTED]\r\nconst label = 'keep me';");
});

test("an explicit secret assignment is masked even when its value looks like code", () => {
  const cases: [string, string][] = [
    ["password: string", "password: [REDACTED]"],
    ["password: string, user: ted", "password: [REDACTED], user: ted"],
    ["password=true", "password=[REDACTED]"],
    ["token: null", "token: [REDACTED]"],
    ["secret: typeof value", "secret: [REDACTED] value"],
    ["password=readToken()", "password=[REDACTED]"],
    ["password: $ecret", "password: [REDACTED]"],
    ["token=process.env", "token=[REDACTED]"],
    ["spring.datasource.password=p(ss", "spring.datasource.password=[REDACTED]"],
    ["db.password=hunter2", "db.password=[REDACTED]"],
    ['const password: string = "hunter2";', 'const password: string = "[REDACTED]";'],
    ["let token: string | undefined = 'abc123';", "let token: string | undefined = '[REDACTED]';"],
    ["private secret: string = s3cr3t-value;", "private secret: string = [REDACTED];"],
    ["password?: string = 42", "password?: string = [REDACTED]"],
    ['password: string = "fixture"', 'password: string = "[REDACTED]"'],
    ['const password: CustomType="fixture";', 'const password: CustomType="[REDACTED]";'],
  ];
  for (const [text, masked] of cases) expect(redactCredentials(text)).toBe(masked);
});

test("redactCredentials leaves ordinary prose and code untouched", () => {
  const harmless = [
    "Reset your password from the settings page.",
    "the task-runner skips the sketch step",
    "ask-me, risk-based, disk-usage and sk-1 are plain words",
    "function readToken(token) { if (!token) return; }",
    "const token = readToken();",
    "if (token === undefined) return;",
    "const accessToken: string;",
    "token: process.env.SLACK_TOKEN",
    "secret => secret.trim()",
    "api_key: $API_KEY",
    "const token = await fetchToken();",
    "const token: string = readToken();",
    "const token: CustomType=readToken();",
    "const password: string;",
    "const secret: typeof value = load();",
    "interface Login { password: string; token?: string }",
    "function login(password: string, token: string | null) {}",
    "private token = readToken();",
    "api_key: ${API_KEY}",
    "A token is required, but no value is shown here.",
    "ghp_short and AKIA123 and AIza-short stay as they are",
  ];
  for (const text of harmless) expect(redactCredentials(text)).toBe(text);
});
