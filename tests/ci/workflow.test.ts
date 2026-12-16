import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// __dirname is not available in ESM; derive from import.meta.url.
const HERE = fileURLToPath(new URL('.', import.meta.url));

const readWorkflow = (file: string): string =>
	readFileSync(resolve(HERE, '..', '..', '.github', 'workflows', file), 'utf8');

const WORKFLOW = readWorkflow('ci.yml');
const MACOS_WORKFLOW = readWorkflow('ci-macos.yml');

describe('ci.yml workflow', () => {
	it('triggers on pull_request against main', () => {
		expect(WORKFLOW).toMatch(
			/^on:[\s\S]*?pull_request:[\s\S]*?branches:\s*\[\s*["']?main["']?\s*\]/m,
		);
	});

	it('defines five required jobs', () => {
		for (const job of ['lint', 'typecheck', 'test', 'audit', 'build']) {
			expect(WORKFLOW).toMatch(new RegExp(`^\\s{2}${job}:`, 'm'));
		}
	});

	it('runs the PR test job on ubuntu-latest only (#172)', () => {
		expect(WORKFLOW).toMatch(/ubuntu-latest/);
		expect(WORKFLOW).not.toMatch(/runs-on:\s*macos/);
	});

	it('uses Node 22', () => {
		expect(WORKFLOW).toMatch(/node-version:\s*["']?22/);
	});

	it("audit uses '--audit-level=high'", () => {
		expect(WORKFLOW).toMatch(/npm audit[^\n]*--audit-level=high/);
	});

	it('includes a bundle-size gate with 1 MB threshold', () => {
		// Either explicit byte-count (1048576 / 1000000) or human-readable "1M" / "1 MB".
		expect(WORKFLOW).toMatch(/(1048576|1000000|1\s?M[B]?)/);
	});
});

/** The lines nested under `on.<event>` (indented deeper than the event key). */
function triggerBlock(workflow: string, event: string): string {
	const lines = workflow.split('\n');
	const start = lines.findIndex((line) => line === `  ${event}:`);
	if (start === -1) return '';
	const block: string[] = [];
	for (const line of lines.slice(start + 1)) {
		if (line.trim() !== '' && !line.startsWith('    ')) break;
		block.push(line);
	}
	return block.join('\n');
}

describe('ci-macos.yml workflow (#172)', () => {
	it('runs the test suite on macos-latest', () => {
		expect(MACOS_WORKFLOW).toMatch(/runs-on:\s*macos-latest/);
		expect(MACOS_WORKFLOW).toMatch(/run:\s*npm test/);
	});

	it('runs on push to main and on manual dispatch', () => {
		expect(MACOS_WORKFLOW).toMatch(/push:\s*\n\s*branches:\s*\[\s*main\s*\]/);
		expect(MACOS_WORKFLOW).toMatch(/workflow_dispatch:/);
	});

	// macOS runners are often never assigned; a run is only worth it when
	// code that must work on macOS changed, on main as on pull requests.
	it.each(['push', 'pull_request'])('filters %s to the restore CLI, its tests and fixture', (event) => {
		const paths = triggerBlock(MACOS_WORKFLOW, event);
		for (const path of [
			'scripts/restore.mjs',
			'tests/services/restore-cli.test.ts',
			'tests/integration/cli-parity.test.ts',
			'tests/lifecycle/phase-8-integration.test.ts',
			'tests/fixtures/merge-spec.json',
			'.github/workflows/ci-macos.yml',
		]) {
			expect(paths, `${event} paths`).toContain(`'${path}'`);
		}
	});
});
