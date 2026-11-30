import assert from "node:assert/strict"
import { test } from "node:test"
import { hasSecret, redactSecrets, redactSecretsIn } from "../src/redactSecrets.ts"

// build fixture credentials from parts so the file itself holds no credential-shaped literal
const repeat = (text: string, length: number): string => text.repeat(Math.ceil(length / text.length)).slice(0, length)
const githubToken = `ghp_${repeat("A1b2C3d4", 36)}`
const npmToken = `npm_${repeat("Z9y8X7w6", 36)}`
const runtaToken = `rt_${repeat("AB12_CD34", 41)}`
const stripeKey = `sk_live_${repeat("51Habc", 24)}`
const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"].join(
	".",
)
const privateKey = ["-----BEGIN RSA PRIVATE KEY-----", "MIIEowIBAAKCAQEA", "-----END RSA PRIVATE KEY-----"].join("\n")

// each credential with the exact text that must remain around it
const credentials: [string, string][] = [
	["git clone https://ci:hunter2pass@github.com/acme/app.git", "git clone https://[redacted]@github.com/acme/app.git"],
	["Authorization: Bearer abcdefghijklmnop1234", "Authorization: [redacted]"],
	["curl -H 'x-auth: Bearer abcdefghijklmnop1234'", "curl -H 'x-auth: [redacted]'"],
	[`remote: ${githubToken} rejected`, "remote: [redacted] rejected"],
	[`github_pat_11ABCDEFG0123456789_abcdefghij in log`, "[redacted] in log"],
	["key sk-ant-api03-abcdefghijklmnop_QRSTUV failed", "key [redacted] failed"],
	["/tmp/sk-sensitivefixture", "/tmp/[redacted]"],
	["password=hunter2hunter2", "password=[redacted]"],
	["AWS_ACCESS_KEY_ID AKIAIOSFODNN7EXAMPLE", "AWS_ACCESS_KEY_ID [redacted]"],
	[`stripe ${stripeKey} live`, "stripe [redacted] live"],
	[`token ${jwt}`, "token [redacted]"],
	[`${privateKey}\nnext line`, "[redacted]\nnext line"],
	["-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk", "[redacted]"],
	["Authorization: abcdef0123456789", "Authorization: [redacted]"],
	["Proxy-Authorization: Basic dXNlcjpwYXNz", "Proxy-Authorization: [redacted]"],
	['{"authorization":"Basic dXNlcjpwYXNzd29yZA=="}', '{"authorization":"[redacted]"}'],
	["slack xoxb-1234567890-abcdefghij posted", "slack [redacted] posted"],
	[`//registry.npmjs.org/:_authToken=${npmToken}`, "//registry.npmjs.org/:_authToken=[redacted]"],
	[`publish with ${npmToken}`, "publish with [redacted]"],
	[`RUNTA_TOKEN=${runtaToken}`, "RUNTA_TOKEN=[redacted]"],
	[`runtime ${runtaToken} ready`, "runtime [redacted] ready"],
	['"apiKey": "abc123def456"', '"apiKey": "[redacted]"'],
	["DB_PASSWORD='p@ss w0rd!'", "DB_PASSWORD='[redacted]'"],
	["PGPASSWORD=hunter2hunter2 psql", "PGPASSWORD=[redacted] psql"],
	["NPMTOKEN=abc123def456ghi psql", "NPMTOKEN=[redacted] psql"],
	['{"accesstoken": "abc123def456ghi"}', '{"accesstoken": "[redacted]"}'],
	["dbpassword: hunter2hunter2", "dbpassword: [redacted]"],
	["sent Basic dXNlcjpwYXNzd29yZA== upstream", "sent [redacted] upstream"],
	["NPM_TOKEN=abc123def456ghi", "NPM_TOKEN=[redacted]"],
	['"accessToken": "q1w2e3r4t5"', '"accessToken": "[redacted]"'],
	["client_secret: s3cr3tvalue", "client_secret: [redacted]"],
	["token=abcdefghijklmnop", "token=[redacted]"],
	["token: hunter", "token: [redacted]"],
	["accessToken=hunter", "accessToken=[redacted]"],
	["NPMTOKEN=hunter npm publish", "NPMTOKEN=[redacted] npm publish"],
]

// identifiers, package names, paths, type annotations and versions that must reach the report unchanged
const ordinary = [
	"Basic usage: run the build first",
	"rt_sigaction(SIGINT, {sa_handler=0x1}, NULL, 8) = 0",
	"npm_config_cache=/home/runner/.npm",
	"✗ token: is not defined",
	'"jsonwebtoken": "^9.0.2"',
	'"@octokit/auth-token": "^5.1.0"',
	"packages/token/src/index.ts",
	"password?: string",
	"password: string",
	"/tmp/npm_payload_for_later",
	'"token": "^1.2.3"',
	'secret: ""',
	"Bearer token required",
	"ASIAN markets reopened",
	"apiKeyHeader = options.header",
	'"jsonwebtoken": "latest"',
	"token=undefined",
	"accessToken=options.token",
	"authToken=process.env.AUTH_TOKEN",
]

test("every credential shape is masked and the text around it is kept", () => {
	for (const [input, expected] of credentials) {
		assert.equal(redactSecrets(input), expected, input)
	}
})

test("ordinary evidence is unchanged", () => {
	for (const input of ordinary) {
		assert.equal(redactSecrets(input), input)
	}
})

test("a labeled key blanks its value unless it is a version or an identifier path", () => {
	assert.deepEqual(
		redactSecretsIn({
			apiKey: "abc123def456",
			DB_PASSWORD: "hunter2",
			token: "^1.2.3",
			"@octokit/auth-token": "^5.1.0",
			jsonwebtoken: "9.0.2",
			"packages/token": "workspace",
		}),
		{
			apiKey: "[redacted]",
			DB_PASSWORD: "[redacted]",
			token: "^1.2.3",
			"@octokit/auth-token": "^5.1.0",
			jsonwebtoken: "9.0.2",
			"packages/token": "workspace",
		},
	)
})

test("a short token without a digit is masked in text and under a token key", () => {
	assert.equal(redactSecrets("token: hunter"), "token: [redacted]")
	assert.deepEqual(
		redactSecretsIn({ token: "hunter", accessToken: "hunter", _authToken: "hunter", NPMTOKEN: "hunter" }),
		{
			token: "[redacted]",
			accessToken: "[redacted]",
			_authToken: "[redacted]",
			NPMTOKEN: "[redacted]",
		},
	)
})

test("a numeric value under a password key is masked and a version under a token key is kept", () => {
	assert.deepEqual(
		redactSecretsIn({
			password: "12345678",
			DB_PASSWORD: "1234",
			apiKey: "2.0.1",
			client_secret: "^1.2.3",
			token: "^1.2.3",
		}),
		{
			password: "[redacted]",
			DB_PASSWORD: "[redacted]",
			apiKey: "[redacted]",
			client_secret: "[redacted]",
			token: "^1.2.3",
		},
	)
})

test("npm's _authToken, _auth and _password fields are blanked without a known token prefix", () => {
	assert.deepEqual(redactSecretsIn({ _authToken: "a1b2c3d4-e5f6", _auth: "dXNlcjpwYXNz", _password: "cGFzcw==" }), {
		_authToken: "[redacted]",
		_auth: "[redacted]",
		_password: "[redacted]",
	})
})

test("a Patch with a dependency named after a token is exported and one holding a model key is left unpublished", () => {
	const mailbox = (line: string): string =>
		`From 0000000000000000000000000000000000000000 Mon Sep 17 00:00:00 2001\nSubject: [PATCH] Upgrade\n\n--- a/package.json\n+++ b/package.json\n@@ -1 +1 @@\n+${line}\n`
	assert.equal(hasSecret(mailbox('    "jsonwebtoken": "^9.0.2",')), false)
	assert.equal(hasSecret(mailbox("const key = 'sk-ant-api03-abcdefghijklmnop_QRSTUV'")), true)
})
