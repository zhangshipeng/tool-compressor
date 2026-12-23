#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KIMI_HOME="${KIMI_CODE_HOME:-$HOME/.kimi-code}"
DEST_DIR="$KIMI_HOME/plugins/managed/tool-compressor"

mkdir -p "$DEST_DIR"
rsync -a --delete "$SRC_DIR/" "$DEST_DIR/"
node - "$KIMI_HOME/plugins/installed.json" "$DEST_DIR" "$SRC_DIR" <<'NODE'
const fs = require('node:fs');
const [instPath, dst, src] = process.argv.slice(2);
const data = JSON.parse(fs.readFileSync(instPath, 'utf8'));
data.plugins = (data.plugins || []).filter((p) => p.id !== 'tool-compressor');
const now = new Date().toISOString();
data.plugins.push({ id: 'tool-compressor', root: dst, source: 'local', enabled: true, installedAt: now, updatedAt: now, originalSource: src });
const tmp = instPath + '.tmp-tc';
fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
fs.renameSync(tmp, instPath);
NODE
echo "Synced to $DEST_DIR. Run /plugins reload (or start a new session) to apply."
