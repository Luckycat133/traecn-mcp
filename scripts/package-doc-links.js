'use strict';

const fs = require('fs');
const path = require('path');

const PUBLIC_REPOSITORY = 'https://github.com/Luckycat133/traecn-mcp';

// Match only reviewed Markdown links. The final npm pack omits the channel
// docs; the official MCPB pack omits .d.ts files. Both may still be present in
// staging, so staging existence is not evidence that a link will ship.
const COMMON = [
  ['docs/RELEASE-MILESTONES.md', 'canonical Homebrew formula', '../Formula/traecnclaw.rb'],
  ['docs/development.md', 'traecn-mcp-development Skill', '../.agents/skills/traecn-mcp-development/SKILL.md'],
  ['docs/development.md', 'naming and compatibility policy', '../.agents/skills/traecn-mcp-development/references/naming-and-architecture.md']
];
const CHANNELS = {
  npm: [
    ['docs/MIGRATING-TO-0.5.md', '`CHANNEL-LEDGER.md`', 'CHANNEL-LEDGER.md']
  ],
  mcpb: [
    ['docs/CHANNEL-LEDGER.md', '`Formula/traecnclaw.rb`', '../Formula/traecnclaw.rb'],
    ['docs/CHANNEL-LEDGER.md', '`Dockerfile`', '../Dockerfile'],
    ['docs/DISTRIBUTION.md', '`distribution/listing-copy.md`', '../distribution/listing-copy.md'],
    ['src/skill/README.md', '`simple-api.d.ts`', './simple-api.d.ts'],
    ['src/skill/README.md', '`traecn-skill.d.ts`', './traecn-skill.d.ts']
  ]
};

function rewriteStagedDocLinks(stagingRoot, { channel, revision }) {
  if (!Object.hasOwn(CHANNELS, channel)) throw new Error('unknown archive documentation channel');
  if (!/^[a-f0-9]{40}$/.test(revision || '')) throw new Error('source revision must be a full Git commit');

  const rewritten = new Map();
  for (const [file, label, href] of [...COMMON, ...CHANNELS[channel]]) {
    const staged = path.join(stagingRoot, file);
    const original = rewritten.get(staged) ?? fs.readFileSync(staged, 'utf8');
    const link = '[' + label + '](' + href + ')';
    const at = original.indexOf(link);
    if (at < 0 || original.indexOf(link, at + link.length) !== -1) {
      throw new Error('Expected one reviewed archive link in ' + file + ': ' + href);
    }
    const target = path.posix.join(path.posix.dirname(file), href);
    const replacement = target.startsWith('.agents/')
      ? label + ' (source checkout only)'
      : '[' + label + '](' + PUBLIC_REPOSITORY + '/blob/' + revision + '/' + target + ')';
    rewritten.set(staged, original.slice(0, at) + replacement + original.slice(at + link.length));
  }
  for (const [file, content] of rewritten) fs.writeFileSync(file, content, 'utf8');
}

module.exports = { PUBLIC_REPOSITORY, rewriteStagedDocLinks };
