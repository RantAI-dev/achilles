import { describe, expect, test } from 'bun:test';

import teams from '../fixtures/teams.json';
import { AUTO_SPACE_TEAM_ID } from '../workspaceStore';

// seed-dev's AUTO_SPACE_TEAM_ID (crates/achilles-server/src/seed_dev/fixtures.rs) names the same
// Engineering team; the gate forbids a web test from reading that Rust file.
describe('demo autoSpace team', () => {
  test('is the Engineering team in teams.json', () => {
    expect(teams.find((team) => team.id === AUTO_SPACE_TEAM_ID)?.name).toBe('Engineering');
  });
});
