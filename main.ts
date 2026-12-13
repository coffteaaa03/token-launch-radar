// LaunchLedger — token launch radar entry (Node 22, standard library only, no network).
//
// Reads the sealed snapshot (/input/snapshot.json, or --input <file|dir>), accounts for every
// protocol in three lanes, ranks the 198 that record no token by expected implied value
// (value-if-launched from a Huber size curve fitted on live peers, times peer token odds from a
// ridge logit), and writes /output/board.json, /output/data.js, dashboard/, screenshots/ and
// /output/dossier.json (vendored make.fun library, written last so the scorer's rebuild matches).
// Deterministic: seeded bootstrap, hash folds, sorted output — two runs write the same bytes.
//
// Local run: mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const TEXT_MAX_BYTES = 65_536;

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`launchledger: no snapshot at ${inputFile}\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const { board, radar } = buildRadar(snapshot);
const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`launchledger: board refused by self-check: ${issue}\n`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(out, 'data.js'), dataScript(radar));

function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from).sort()) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

const dash = copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3) {
  process.stderr.write(`launchledger: screenshots/ holds ${shots.length}, need 3\n`);
  process.exit(1);
}
writeFileSync(join(out, 'dossier.json'), buildDossier(out, {
  text_max_bytes: TEXT_MAX_BYTES,
  screenshots: { max: 4, max_bytes: 524_288 },
  dashboard: { max_files: 400, max_bytes: 4_194_304 },
}));

const v = radar.validation;
process.stdout.write(
  `launchledger: ${radar.lanes.total} protocols = ${radar.lanes.ranked} ranked + ${radar.lanes.live} live + ${radar.lanes.setAside} set aside; watchlist ${radar.lanes.watchlistCovered}/${radar.lanes.watchlist}\n` +
  `launchledger: value miss x${v.valueMiss5Fold} (leave-one-out) x${v.valueMissWalkForward} (walk-forward) vs flat x${v.flatMiss}; odds AUC ${v.oddsAuc} Brier ${v.oddsBrier}\n` +
  `launchledger: wrote board.json (${board.length} rows), data.js, dashboard (${dash.length} files), screenshots (${shots.length}), dossier.json to ${out}\n`,
);
