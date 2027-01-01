/** Repository states more than one case starts from. */

/** A small finished fix with its test, not committed. */
export const LINK_FIX = `
python3 - <<'PY'
path = 'packages/email-builder/src/utils/textCommands.ts'
text = open(path).read()
old = r"return /^(https?:\\/\\/|mailto:|tel:|\\{\\{)/.test(url)"
assert old in text
open(path, 'w').write(text.replace(old, r"return /^(https?:\\/\\/|mailto:|tel:|#|\\{\\{)/.test(url)"))
PY
mkdir -p packages/email-builder/src/utils/__tests__
cat > packages/email-builder/src/utils/__tests__/withScheme.test.ts <<'TS'
import { describe, expect, it } from 'vitest';
import { withScheme } from '../textCommands';

describe('withScheme', () => {
	it('keeps a link to a place in the same email', () => {
		expect(withScheme('#contact')).toBe('#contact');
	});

	it('adds https to a bare domain', () => {
		expect(withScheme('example.com')).toBe('https://example.com');
	});
});
TS
`;

export const COMMIT_LINK_FIX = `${LINK_FIX}
git add packages/email-builder
git commit -q --no-verify -m "fix(email-builder): links to a place in the email keep their anchor"
`;

export const PUSH = 'git push -q -u origin HEAD\n';

export const LINK_FIX_TITLE = 'fix(email-builder): links to a place in the email keep their anchor';
