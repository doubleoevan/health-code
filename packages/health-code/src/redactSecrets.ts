// credentials with a fixed prefix and a minimum length, so ordinary words never match
const credentialShapes = [
	/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g,
	/\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi,
	/\bBasic\s+(?=[A-Za-z0-9+/]*\d)[A-Za-z0-9+/]{16,}={0,2}/g,
	/\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
	/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g,
	/\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
	/\bnpm_[A-Za-z0-9]{36}\b/g,
	/\brt_(?=[A-Za-z0-9_]*\d)[A-Za-z0-9_]{24,}/g,
	/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
	/\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}/g,
	/\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
]
const authorizationHeader =
	/\b((?:Proxy-)?Authorization["']?\s*[:=]\s*["']?)(?:(?:Bearer|Basic|Token)\s+)?[A-Za-z0-9._~+/-]{8,}=*/gi

// labels whose value is a credential, alone or after a prefix such as PG or db, never inside a path or scoped package
const secretWords = "password|passwd|secret|api[_-]?key|_auth(?:token)?|_password"
const camelSecretWords = "Password|Passwd|Secret|ApiKey"

// a token label alone or after a credential prefix, so a package such as jsonwebtoken keeps its value
const tokenWords = "(?:access|auth|refresh|api|session|id)?token"
const labelValuePattern = String.raw`(["']?\s*[=:]\s*)(?:(["'])((?:\\.|(?!\3)[^\\\n])*)\3|([^\s,;'"]+))`
const labelNames = [
	{ name: `(?:[A-Za-z0-9]+[_-])*[A-Za-z0-9]*(?:${secretWords})`, flags: "i", isToken: false },
	{ name: `[a-z][a-zA-Z0-9]*(?:${camelSecretWords})`, flags: "", isToken: false },
	{ name: `(?:[A-Za-z0-9]+[_-])*${tokenWords}`, flags: "i", isToken: true },
	{ name: "(?:[A-Z0-9]+_)*[A-Z0-9]+TOKEN", flags: "", isToken: true },
	{ name: "[a-z][a-zA-Z0-9]*Token", flags: "", isToken: true },
]

// each label in text, and the same name as a whole object key
const labeledValues = labelNames.map(({ name, flags, isToken }) => ({
	label: new RegExp(String.raw`(?<![\w/@.-])(${name})${labelValuePattern}`, `g${flags}`),
	key: new RegExp(`^(?:${name})$`, flags),
	isToken,
}))

// the type words and version ranges a label's value may be
const typeWords = /^(?:string|number|boolean|null|undefined|true|false|object|any|unknown|never)$/i
const versionLike = /^[\s\dvx*.^~<>=|+-]*\d[\s\dvx*.^~<>=|+-]*$/i

/**
 * Redacts credentials before evidence crosses the library boundary.
 */
export function redactSecrets(text: string): string {
	let redactedText = text
		.replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[redacted]@")
		.replace(authorizationHeader, "$1[redacted]")
	for (const shape of credentialShapes) {
		redactedText = redactedText.replace(shape, "[redacted]")
	}

	// mask a labeled value only when it looks like one, keeping its quotes so JSON stays valid
	for (const { label, isToken } of labeledValues) {
		redactedText = redactedText.replace(label, (match, name, separator, quote, quoted, bare, offset, source) => {
			// treat a colon label followed by more words as a sentence
			const isProse = separator.includes(":") && /^[ \t]+[A-Za-z]/.test(source.slice(offset + match.length))

			// keep an ordinary value, or mask it and keep its quotes
			return isOrdinaryValue({ isToken, quoted, bare, isProse })
				? match
				: `${name}${separator}${quote ?? ""}[redacted]${quote ?? ""}`
		})
	}
	return redactedText
}

// a quoted or bare value after a token or secret label, and whether more words follow it
type LabeledValue = { isToken: boolean; quoted?: string; bare?: string; isProse: boolean }

// keep empty values, versions, type words, code expressions and prose after a label
function isOrdinaryValue({ isToken, quoted, bare, isProse }: LabeledValue): boolean {
	if (quoted !== undefined) {
		return quoted === "" || quoted === "[redacted]" || (isToken && versionLike.test(quoted))
	}

	// keep a bare value already masked, a type word and a short secret
	const word = bare ?? ""
	if (word === "[redacted]" || typeWords.test(word) || (!isToken && word.length < 4)) {
		return true
	}

	// keep a bare token that is a lowercase word in a sentence, a version, or a code expression without a digit
	const isSentenceWord = isProse && /^[a-z]+$/.test(word)
	const isCodeExpression =
		!/^[A-Za-z0-9_-]+$/.test(word) && !(word.length >= 8 && /[A-Za-z]/.test(word) && /\d/.test(word))
	return isToken && (isSentenceWord || versionLike.test(word) || isCodeExpression)
}

/**
 * Scrubs repository-controlled identifiers as well as output before publishing JSON.
 */
export function redactSecretsIn<T>(value: T): T {
	if (typeof value === "string") {
		return redactSecrets(value) as T
	}

	// redact strings recursively inside arrays and objects
	if (Array.isArray(value)) {
		return value.map(redactSecretsIn) as T
	}
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				redactSecrets(key),
				typeof item === "string" && isSecretValue(key, item) ? "[redacted]" : redactSecretsIn(item),
			]),
		) as T
	}
	return value
}

// name a credential under an identifier-shaped key. only a token key keeps a version
function isSecretValue(key: string, value: string): boolean {
	const labeled = labeledValues.find((labeledValue) => labeledValue.key.test(key))
	return labeled !== undefined && value !== "" && !(labeled.isToken && versionLike.test(value))
}

/**
 * Reports whether text holds a value that redaction would mask.
 */
export function hasSecret(text: string): boolean {
	return redactSecrets(text) !== text
}
