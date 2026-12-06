import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startBot, type Bot } from '../src/bot.js';
import { applyJob, type Outcome } from '../src/jobs.js';
import { createLarry } from '../src/larry.js';
import { QueryError } from '../src/serverquery.js';
import { FakeLarry, LARRY_SECRET, LARRY_URL } from './fake-larry.js';
import { FakeTeamSpeak } from './fake-serverquery.js';

// Made-up identities: none of these is a real TeamSpeak client.
const UID = 'FakeUidAlphaAAAAAAAAAAAAAAA=';
const OTHER_UID = 'FakeUidBravoBBBBBBBBBBBBBBB=';

let larry: FakeLarry;
let teamspeak: FakeTeamSpeak;
let bot: Bot | undefined;
const logs: string[] = [];

function start(): Bot {
  bot = startBot({
    connect: teamspeak.connect,
    larry: createLarry({ url: LARRY_URL, secret: LARRY_SECRET, fetch: larry.fetch }),
    log: (line) => logs.push(line),
  });
  return bot;
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-11-22T12:00:00Z') });
  larry = new FakeLarry();
  teamspeak = new FakeTeamSpeak();
  logs.length = 0;
});

afterEach(async () => {
  await bot?.stop();
  bot = undefined;
  vi.useRealTimers();
});

describe('set-groups', () => {
  it('adds and removes exactly the groups named, sends applied and acks the job', async () => {
    teamspeak.addClient(UID, '41', [7, 9, 12]);
    larry.enqueue({ jobId: 'job-1', type: 'set-groups', uid: UID, add: [10, 11], remove: [9] });
    start();
    await vi.advanceTimersByTimeAsync(100);

    expect(teamspeak.groupsOf(UID)).toEqual([7, 10, 11, 12]);
    expect(larry.results).toEqual([{ type: 'applied', jobId: 'job-1' }]);
    expect(larry.acked).toEqual(['job-1']);
    expect(larry.retried).toEqual([]);
    expect(larry.waiting).toEqual([]);
  });

  it('calls larry with its secret', async () => {
    start();
    await vi.advanceTimersByTimeAsync(100);
    expect(larry.requests.length).toBeGreaterThan(0);
    for (const request of larry.requests) expect(request.authorization).toBe(`Bearer ${LARRY_SECRET}`);
    expect(larry.requests[0]).toMatchObject({ path: '/teamspeak/jobs/pull', body: { max: 10 } });
  });

  it('counts a group the client already has, or no longer has, as done', async () => {
    teamspeak.addClient(UID, '41', [10]);
    larry.enqueue({ jobId: 'job-1', type: 'set-groups', uid: UID, add: [10, 11], remove: [9] });
    start();
    await vi.advanceTimersByTimeAsync(100);

    expect(teamspeak.groupsOf(UID)).toEqual([10, 11]);
    expect(larry.results).toEqual([{ type: 'applied', jobId: 'job-1' }]);
    expect(larry.acked).toEqual(['job-1']);
  });

  it('fails an unknown UID with "unknown uid" and acks it rather than retrying', async () => {
    larry.enqueue({ jobId: 'job-1', type: 'set-groups', uid: UID, add: [10], remove: [] });
    start();
    await vi.advanceTimersByTimeAsync(100);

    expect(larry.results).toEqual([{ type: 'failed', jobId: 'job-1', error: 'unknown uid' }]);
    expect(larry.acked).toEqual(['job-1']);
    expect(larry.retried).toEqual([]);
  });

  it('asks for a retry on a ServerQuery error, and sends failed with the error', async () => {
    teamspeak.addClient(UID, '41');
    teamspeak.failNextCommand = new QueryError('2568', 'insufficient client permissions');
    larry.enqueue({ jobId: 'job-1', type: 'set-groups', uid: UID, add: [10], remove: [] });
    start();
    await vi.advanceTimersByTimeAsync(100);

    expect(larry.retried).toEqual(['job-1']);
    expect(larry.acked).toEqual([]);
    expect(larry.results).toEqual([
      { type: 'failed', jobId: 'job-1', error: 'ServerQuery error 2568: insufficient client permissions' },
    ]);
  });

  it('names the refused permission and the group it was changing when TeamSpeak refuses one', async () => {
    teamspeak.addClient(UID, '41', [7, 18]);
    teamspeak.failCommand = { prefix: 'servergroupdelclient 18 ', error: new QueryError('2568', 'insufficient client permissions', 193) };
    larry.enqueue({ jobId: 'job-1', type: 'set-groups', uid: UID, add: [], remove: [7, 18] });
    start();
    await vi.advanceTimersByTimeAsync(100);

    expect(larry.retried).toEqual(['job-1']);
    expect(larry.results).toEqual([
      { type: 'failed', jobId: 'job-1', error: 'ServerQuery error 2568: insufficient client permissions (failed_permid 193), removing group 18' },
    ]);
  });

  it('applies each job of a pull on its own, acking some and retrying others in one call', async () => {
    teamspeak.addClient(UID, '41');
    teamspeak.addClient(OTHER_UID, '42');
    larry.enqueue(
      { jobId: 'job-1', type: 'set-groups', uid: UID, add: [10], remove: [] },
      { jobId: 'job-2', type: 'set-groups', uid: OTHER_UID, add: [11], remove: [] },
    );
    teamspeak.failNextCommand = new QueryError('2568', 'insufficient client permissions');
    start();
    await vi.advanceTimersByTimeAsync(100);

    expect(larry.retried).toEqual(['job-1']);
    expect(larry.acked).toEqual(['job-2']);
    expect(teamspeak.groupsOf(OTHER_UID)).toEqual([11]);
    expect(larry.requests.filter((request) => request.path === '/teamspeak/jobs/ack')).toEqual([
      expect.objectContaining({ body: { acks: ['job-2'], retries: ['job-1'] } }),
    ]);
  });

  it('waits 5 seconds before pulling again after a retry, so a failing job is not tried in a burst', async () => {
    teamspeak.addClient(UID, '41');
    larry.enqueue({ jobId: 'job-1', type: 'set-groups', uid: UID, add: [10], remove: [] });
    teamspeak.failNextCommand = new QueryError('2568', 'insufficient client permissions');
    start();
    await vi.advanceTimersByTimeAsync(4_900);
    expect(larry.pullCount()).toBe(1);

    // The pull that gets the job back, then one straight after that finds nothing.
    await vi.advanceTimersByTimeAsync(100);
    expect(larry.pullCount()).toBe(3);
    expect(larry.acked).toEqual(['job-1']);
    expect(teamspeak.groupsOf(UID)).toEqual([10]);
  });

  it('asks for a retry of a job type it does not know', async () => {
    larry.enqueue({ jobId: 'job-1', type: 'some-later-type', uid: UID } as never);
    start();
    await vi.advanceTimersByTimeAsync(100);

    expect(larry.retried).toEqual(['job-1']);
    expect(larry.results).toEqual([{ type: 'failed', jobId: 'job-1', error: 'unknown job type: some-later-type' }]);
  });
});

describe('admin groups', () => {
  it.each([
    ['add', { add: [10, 6], remove: [] }, 6],
    ['remove', { add: [10], remove: [27] }, 27],
    ['add of the query group', { add: [1], remove: [] }, 1],
  ])('refuses a set-groups job touching an admin group (%s), fails it and acks it', async (_name, change, group) => {
    teamspeak.addClient(UID, '41', [7]);
    larry.enqueue({ jobId: 'job-1', type: 'set-groups', uid: UID, ...change });
    start();
    await vi.advanceTimersByTimeAsync(100);

    expect(larry.results).toEqual([{ type: 'failed', jobId: 'job-1', error: `admin group ${group}` }]);
    expect(larry.acked).toEqual(['job-1']);
    expect(larry.retried).toEqual([]);
    expect(teamspeak.groupsOf(UID)).toEqual([7]);
    expect(teamspeak.commands).toEqual([]);
  });
});

describe('set-position-group', () => {
  const POSITIONS = [20, 21, 22];

  async function run(job: { sgid: number | null; positionGroups?: number[]; uid?: string }): Promise<void> {
    larry.enqueue({ jobId: 'job-1', type: 'set-position-group', uid: job.uid ?? UID, sgid: job.sgid, positionGroups: job.positionGroups ?? POSITIONS });
    start();
    await vi.advanceTimersByTimeAsync(100);
  }

  function expectApplied(): void {
    expect(larry.results).toEqual([{ type: 'applied', jobId: 'job-1' }]);
    expect(larry.acked).toEqual(['job-1']);
  }

  it('gives a member with no position group the one asked for', async () => {
    teamspeak.addClient(UID, '41', [7]);
    await run({ sgid: 21 });
    expect(teamspeak.groupsOf(UID)).toEqual([7, 21]);
    expectApplied();
  });

  describe('commands sent', () => {
    const writes = (): string[] => teamspeak.commands.filter((command) => command.startsWith('servergroupaddclient') || command.startsWith('servergroupdelclient'));

    it('sends no add or remove for a member already on sgid', async () => {
      teamspeak.addClient(UID, '41', [7, 22]);
      await run({ sgid: 22 });
      expect(writes()).toEqual([]);
    });

    it('sends exactly one remove and one add for a swap', async () => {
      teamspeak.addClient(UID, '41', [7, 20]);
      await run({ sgid: 22 });
      expect(writes()).toEqual(['servergroupdelclient 20 41', 'servergroupaddclient 22 41']);
    });

    it('sends exactly one add for a member with none', async () => {
      teamspeak.addClient(UID, '41', [7]);
      await run({ sgid: 21 });
      expect(writes()).toEqual(['servergroupaddclient 21 41']);
    });

    it('sends exactly one remove for null when one is held', async () => {
      teamspeak.addClient(UID, '41', [7, 21]);
      await run({ sgid: null });
      expect(writes()).toEqual(['servergroupdelclient 21 41']);
    });
  });

  it('swaps another position group for it', async () => {
    teamspeak.addClient(UID, '41', [7, 20]);
    await run({ sgid: 22 });
    expect(teamspeak.groupsOf(UID)).toEqual([7, 22]);
    expectApplied();
  });

  it('changes nothing for a member already on it', async () => {
    teamspeak.addClient(UID, '41', [7, 22]);
    await run({ sgid: 22 });
    expect(teamspeak.groupsOf(UID)).toEqual([7, 22]);
    expectApplied();
  });

  it('removes every position group held when sgid is null', async () => {
    teamspeak.addClient(UID, '41', [7, 20, 21]);
    await run({ sgid: null });
    expect(teamspeak.groupsOf(UID)).toEqual([7]);
    expectApplied();
  });

  it('works for a UID that is not connected', async () => {
    teamspeak.addClient(UID, '41', []);
    teamspeak.addClient(OTHER_UID, '42', []);
    teamspeak.connectClient(OTHER_UID);
    await run({ sgid: 20 });
    expect(teamspeak.groupsOf(UID)).toEqual([20]);
    expectApplied();
  });

  it('leaves the member\'s other groups untouched', async () => {
    teamspeak.addClient(UID, '41', [7, 9, 12, 20]);
    await run({ sgid: 21 });
    expect(teamspeak.groupsOf(UID)).toEqual([7, 9, 12, 21]);
  });

  it.each([
    ['sgid', { sgid: 6, positionGroups: [6, 20] }, 6],
    ['positionGroups', { sgid: 20, positionGroups: [20, 27] }, 27],
  ])('refuses an admin group in %s and changes nothing', async (_name, job, group) => {
    teamspeak.addClient(UID, '41', [7, 20]);
    await run(job);
    expect(larry.results).toEqual([{ type: 'failed', jobId: 'job-1', error: `admin group ${group}` }]);
    expect(larry.acked).toEqual(['job-1']);
    expect(larry.retried).toEqual([]);
    expect(teamspeak.groupsOf(UID)).toEqual([7, 20]);
    expect(teamspeak.commands).toEqual([]);
  });

  it('refuses an sgid that is not in positionGroups', async () => {
    teamspeak.addClient(UID, '41', [7, 20]);
    await run({ sgid: 30 });
    expect(larry.results).toEqual([{ type: 'failed', jobId: 'job-1', error: 'not a position group: 30' }]);
    expect(larry.acked).toEqual(['job-1']);
    expect(teamspeak.groupsOf(UID)).toEqual([7, 20]);
    expect(teamspeak.commands).toEqual([]);
  });

  it('fails an unknown UID with "unknown uid" and acks it', async () => {
    await run({ sgid: 20 });
    expect(larry.results).toEqual([{ type: 'failed', jobId: 'job-1', error: 'unknown uid' }]);
    expect(larry.acked).toEqual(['job-1']);
    expect(larry.retried).toEqual([]);
  });
});

describe('sync-position-groups', () => {
  // Made-up groups and tags. The server's other groups: an admin group, the default group and two more,
  // the highest sort id among them 55, so position groups sort from 56.
  const OTHERS: { sgid: number; name: string; permissions: Record<string, number> }[] = [
    { sgid: 6, name: 'Fake Admin', permissions: { i_group_sort_id: 10 } },
    { sgid: 8, name: 'Fake Guest', permissions: {} },
    { sgid: 20, name: 'Fake Member', permissions: { i_group_sort_id: 40, i_group_show_name_in_tree: 0 } },
    { sgid: 21, name: 'Fake Staff', permissions: { i_group_sort_id: 55, i_group_needed_member_add_power: 75 } },
  ];
  const TAGS = ['QQA 10', 'QQA 20', 'QQB APP'];

  function position(talkPower: number, sortId: number): Record<string, number> {
    return {
      i_client_talk_power: talkPower,
      i_group_sort_id: sortId,
      i_group_show_name_in_tree: 1,
      i_group_needed_member_add_power: 50,
      i_group_needed_member_remove_power: 50,
      i_group_needed_modify_power: 50,
    };
  }

  beforeEach(() => {
    for (const group of OTHERS) teamspeak.addGroup(group.sgid, group.name, group.permissions);
  });

  async function sync(tags: string[], known: number[]): Promise<Outcome> {
    const session = await teamspeak.connect();
    try {
      return await applyJob(session, { jobId: 'job-1', type: 'sync-position-groups', tags, known });
    } finally {
      await session.quit();
    }
  }

  /** The sgids a `position-groups` outcome reports. */
  function sgidsOf(outcome: Outcome): number[] {
    return outcome.result.type === 'position-groups' ? outcome.result.groups.map((group) => group.sgid) : [];
  }

  function positionGroups(): { sgid: number; name: string; permissions: Record<string, number> }[] {
    return teamspeak.groups().filter((group) => !OTHERS.some((other) => other.sgid === group.sgid));
  }

  function writes(): string[] {
    return teamspeak.commands.filter((command) => !/^servergroup(list|permlist|clientlist)\b/.test(command));
  }

  it('makes one group per tag on the first run, each with its place in the order, and reports every sgid', async () => {
    const outcome = await sync(TAGS, []);

    expect(outcome).toEqual({
      jobId: 'job-1',
      ack: true,
      result: {
        type: 'position-groups',
        jobId: 'job-1',
        groups: [
          { tag: 'QQA 10', sgid: 100 },
          { tag: 'QQA 20', sgid: 101 },
          { tag: 'QQB APP', sgid: 102 },
        ],
      },
    });
    expect(positionGroups()).toEqual([
      { sgid: 100, name: 'QQA 10', permissions: position(3, 56) },
      { sgid: 101, name: 'QQA 20', permissions: position(2, 57) },
      { sgid: 102, name: 'QQB APP', permissions: position(1, 58) },
    ]);
  });

  it('only reads when run again with the sgids it reported', async () => {
    const first = await sync(TAGS, []);
    teamspeak.commands.length = 0;
    const before = teamspeak.groups();

    const again = await sync(TAGS, sgidsOf(first));

    expect(again).toEqual(first);
    expect(teamspeak.commands.length).toBeGreaterThan(0);
    expect(writes()).toEqual([]);
    expect(teamspeak.groups()).toEqual(before);
  });

  it('deletes the group of a tag that was dropped, and moves the rest up', async () => {
    const known = sgidsOf(await sync(TAGS, []));

    const outcome = await sync(['QQA 10', 'QQB APP'], known);

    expect(sgidsOf(outcome)).toEqual([100, 102]);
    expect(writes()).toContain('servergroupdel 101');
    expect(positionGroups()).toEqual([
      { sgid: 100, name: 'QQA 10', permissions: position(2, 56) },
      { sgid: 102, name: 'QQB APP', permissions: position(1, 57) },
    ]);
  });

  it('creates a group for a tag that was added', async () => {
    const known = sgidsOf(await sync(['QQA 10', 'QQB APP'], []));

    const outcome = await sync(TAGS, known);

    expect(sgidsOf(outcome)).toEqual([100, 102, 101]);
    expect(positionGroups()).toEqual([
      { sgid: 100, name: 'QQA 10', permissions: position(3, 56) },
      { sgid: 101, name: 'QQB APP', permissions: position(1, 58) },
      { sgid: 102, name: 'QQA 20', permissions: position(2, 57) },
    ]);
  });

  it('makes a new group and deletes the old when one tag is dropped and another added, never renaming', async () => {
    const known = sgidsOf(await sync(TAGS, []));
    teamspeak.commands.length = 0;

    const outcome = await sync(['QQA 10', 'QQA 30', 'QQB APP'], known);

    expect(sgidsOf(outcome)).toEqual([100, 103, 102]);
    expect(writes().map((command) => command.split(' ')[0])).toEqual(['servergroupadd', 'servergroupaddperm', 'servergroupdel']);
    expect(positionGroups()).toEqual([
      { sgid: 100, name: 'QQA 10', permissions: position(3, 56) },
      { sgid: 102, name: 'QQB APP', permissions: position(1, 58) },
      { sgid: 103, name: 'QQA 30', permissions: position(2, 57) },
    ]);
  });

  it('gives talk power and sort id by the new order when the order changes', async () => {
    const known = sgidsOf(await sync(TAGS, []));
    teamspeak.commands.length = 0;

    const outcome = await sync(['QQB APP', 'QQA 10', 'QQA 20'], known);

    expect(sgidsOf(outcome)).toEqual([102, 100, 101]);
    expect(positionGroups()).toEqual([
      { sgid: 100, name: 'QQA 10', permissions: position(2, 57) },
      { sgid: 101, name: 'QQA 20', permissions: position(1, 58) },
      { sgid: 102, name: 'QQB APP', permissions: position(3, 56) },
    ]);
    expect(writes().some((command) => command.startsWith('servergroupadd ') || command.startsWith('servergroupdel'))).toBe(false);
  });

  it('ignores a known sgid that is no longer on the server', async () => {
    const known = sgidsOf(await sync(TAGS, []));
    teamspeak.commands.length = 0;

    const outcome = await sync(TAGS, [...known, 555]);

    expect(outcome.ack).toBe(true);
    expect(sgidsOf(outcome)).toEqual(known);
    expect(writes()).toEqual([]);
    expect(teamspeak.commands.some((command) => command.includes('555'))).toBe(false);
  });

  it.each([6, 8, 27, 1])('refuses a job whose known names admin group %i, changing nothing', async (admin) => {
    const known = sgidsOf(await sync(TAGS, []));
    teamspeak.commands.length = 0;
    const before = teamspeak.groups();

    const outcome = await sync(['QQA 10'], [...known, admin]);

    expect(outcome).toEqual({ jobId: 'job-1', ack: true, result: { type: 'failed', jobId: 'job-1', error: `admin group ${admin}` } });
    expect(teamspeak.commands).toEqual([]);
    expect(teamspeak.groups()).toEqual(before);
  });

  it.each([
    ['has a member', { i_group_sort_id: 12 }, true, 'it has 1 member'],
    ['holds a permission a position group does not', { i_group_sort_id: 12, b_client_ignore_antiflood: 1 }, false, 'it holds b_client_ignore_antiflood = 1, which no position group does'],
    ['needs another power to add a member', { i_group_needed_member_add_power: 75 }, false, 'its i_group_needed_member_add_power is 75, not 50'],
    ['needs another power to modify it', { i_client_talk_power: 2, i_group_needed_modify_power: 0 }, false, 'its i_group_needed_modify_power is 0, not 50'],
  ])('fails a tag whose name a group it was not given holds when that group %s, saying why, leaving it alone and changing nothing', async (_name, permissions, member, why) => {
    teamspeak.addGroup(30, 'QQA 20', permissions);
    if (member) teamspeak.addClient(UID, '41', [30]);
    const before = teamspeak.groups();

    const outcome = await sync(TAGS, []);

    expect(outcome).toEqual({ jobId: 'job-1', ack: true, result: { type: 'failed', jobId: 'job-1', error: `name taken: QQA 20 (sgid 30): ${why}` } });
    expect(writes()).toEqual([]);
    expect(teamspeak.groups()).toEqual(before);
    expect(teamspeak.groupsOf(UID)).toEqual(member ? [30] : []);
  });

  it('never takes over an admin group, even one that looks like a position group', async () => {
    const before = teamspeak.groups();

    const outcome = await sync(['QQA 10', 'Fake Guest'], []);

    expect(outcome.result).toEqual({ type: 'failed', jobId: 'job-1', error: 'name taken: Fake Guest (sgid 8): it is an admin group' });
    expect(writes()).toEqual([]);
    expect(teamspeak.groups()).toEqual(before);
  });

  it('takes over a group left as TeamSpeak makes one: permanent, with only its needed powers set', async () => {
    const asMade = { b_group_is_permanent: 1, i_group_needed_modify_power: 50, i_group_needed_member_add_power: 50, i_group_needed_member_remove_power: 50 };
    teamspeak.addGroup(32, 'QQA 10', asMade);

    const outcome = await sync(TAGS, []);

    expect(sgidsOf(outcome)).toEqual([32, 100, 101]);
    expect(positionGroups().find((group) => group.sgid === 32)).toEqual({ sgid: 32, name: 'QQA 10', permissions: { ...asMade, ...position(3, 56) } });
  });

  it('takes over an empty group holding only position permissions, or none, and gives it its place', async () => {
    teamspeak.addGroup(30, 'QQA 20', { i_client_talk_power: 9, i_group_needed_member_add_power: 50 });
    teamspeak.addGroup(31, 'QQB APP');

    const outcome = await sync(TAGS, []);

    expect(outcome.result).toEqual({
      type: 'position-groups',
      jobId: 'job-1',
      groups: [
        { tag: 'QQA 10', sgid: 100 },
        { tag: 'QQA 20', sgid: 30 },
        { tag: 'QQB APP', sgid: 31 },
      ],
    });
    expect(positionGroups()).toEqual([
      { sgid: 30, name: 'QQA 20', permissions: position(2, 57) },
      { sgid: 31, name: 'QQB APP', permissions: position(1, 58) },
      { sgid: 100, name: 'QQA 10', permissions: position(3, 56) },
    ]);
  });

  it('never renames, changes or deletes a group not in known', async () => {
    teamspeak.addGroup(30, 'QQZ 99', { i_client_talk_power: 4, i_group_sort_id: 12 });
    const others = () => teamspeak.groups().filter((group) => group.sgid < 100);
    const before = others();

    const known = sgidsOf(await sync(TAGS, []));
    await sync(['QQA 30'], known); // one made, three deleted
    await sync(['QQB APP', 'QQA 30', 'QQA 40'], [known[0] ?? 0]);

    expect(others()).toEqual(before);
    for (const sgid of before.map((group) => group.sgid)) {
      expect(writes().filter((command) => command.split(' ')[1] === String(sgid))).toEqual([]);
    }
  });

  it('converges when the same job is applied again, as after its lease ran out, making no second group', async () => {
    const first = await sync(TAGS, []);
    const before = teamspeak.groups();
    teamspeak.commands.length = 0;

    const again = await sync(TAGS, []);

    expect(again).toEqual(first);
    expect(sgidsOf(again)).toEqual([100, 101, 102]);
    expect(writes()).toEqual([]);
    expect(teamspeak.groups()).toEqual(before);
  });

  it('converges when the same job runs again after a try cut off part-way', async () => {
    // The first try creates the first group and sets two of its permissions, then is refused.
    teamspeak.refusedPermissions.add('i_group_show_name_in_tree');
    expect((await sync(TAGS, [])).ack).toBe(false);
    teamspeak.refusedPermissions.clear();
    teamspeak.failCommand = { prefix: 'servergroupadd QQB', error: new QueryError('2568', 'insufficient client permissions') };
    expect((await sync(['QQA 10', 'QQA 20', 'QQB APP', 'QQC APP'], [])).ack).toBe(false);

    const outcome = await sync(['QQA 10', 'QQA 20', 'QQB APP', 'QQC APP'], []);

    expect(outcome.ack).toBe(true);
    expect(sgidsOf(outcome)).toEqual([100, 101, 102, 103]);
    expect(positionGroups()).toEqual([
      { sgid: 100, name: 'QQA 10', permissions: position(4, 56) },
      { sgid: 101, name: 'QQA 20', permissions: position(3, 57) },
      { sgid: 102, name: 'QQB APP', permissions: position(2, 58) },
      { sgid: 103, name: 'QQC APP', permissions: position(1, 59) },
    ]);
  });

  it('asks for a retry, naming what it was doing, when ServerQuery refuses a command part-way', async () => {
    teamspeak.failCommand = { prefix: 'servergroupadd QQA 20', error: new QueryError('2568', 'insufficient client permissions', 4) };

    const outcome = await sync(TAGS, []);

    expect(outcome).toEqual({
      jobId: 'job-1',
      ack: false,
      result: { type: 'failed', jobId: 'job-1', error: 'ServerQuery error 2568: insufficient client permissions (failed_permid 4), creating group QQA 20' },
    });
  });

  it('names the permission and value TeamSpeak refused, and sets the ones it allows', async () => {
    teamspeak.refusedPermissions.add('i_group_sort_id');

    const outcome = await sync(TAGS, []);

    expect(outcome).toEqual({
      jobId: 'job-1',
      ack: false,
      result: { type: 'failed', jobId: 'job-1', error: "ServerQuery error 2570: insufficient permission modify power, setting group 100's i_group_sort_id to 56" },
    });
    // The first group got the one permission before the refused one; nothing after it was tried.
    expect(positionGroups()).toEqual([{ sgid: 100, name: 'QQA 10', permissions: { i_client_talk_power: 3 } }]);
  });
});

describe('report-accounts', () => {
  const THIRD_UID = 'FakeUidCharlieCCCCCCCCCCCC=';
  const FOURTH_UID = 'FakeUidDeltaDDDDDDDDDDDDDD=';

  it('answers with the holders of the named groups, all their groups, and who is connected', async () => {
    teamspeak.addClient(UID, '41', [7, 12, 8]);
    teamspeak.addClient(OTHER_UID, '42', [12]);
    teamspeak.addClient(THIRD_UID, '43', [99]); // holds no named group
    teamspeak.addClient(FOURTH_UID, '44', [7, 12]); // holds two named groups: listed once
    teamspeak.connectClient(UID);
    teamspeak.connectClient(THIRD_UID);
    teamspeak.connectQueryClient('FakeQueryClientQQQQQQQQQQ=');
    larry.enqueue({ jobId: 'job-1', type: 'report-accounts', groups: [7, 12, 50] });
    start();
    await vi.advanceTimersByTimeAsync(100);

    expect(larry.results).toHaveLength(1);
    const [result] = larry.results;
    expect(result).toMatchObject({ type: 'accounts', connected: [UID, THIRD_UID] });
    const holders = result?.type === 'accounts' ? result.holders : [];
    expect(holders).toHaveLength(3);
    expect(holders).toEqual(
      expect.arrayContaining([
        { uid: UID, groups: [7, 8, 12] },
        { uid: OTHER_UID, groups: [12] },
        { uid: FOURTH_UID, groups: [7, 12] },
      ]),
    );
    expect(larry.acked).toEqual(['job-1']);
  });

  it('answers with no holders when nobody holds the groups', async () => {
    larry.enqueue({ jobId: 'job-1', type: 'report-accounts', groups: [7] });
    start();
    await vi.advanceTimersByTimeAsync(100);

    expect(larry.results).toEqual([{ type: 'accounts', holders: [], connected: [] }]);
    expect(larry.acked).toEqual(['job-1']);
  });

  it('asks for a retry when ServerQuery fails part-way', async () => {
    teamspeak.addClient(UID, '41', [7]);
    teamspeak.failNextCommand = new QueryError('2568', 'insufficient client permissions');
    larry.enqueue({ jobId: 'job-1', type: 'report-accounts', groups: [7] });
    start();
    await vi.advanceTimersByTimeAsync(100);

    expect(larry.retried).toEqual(['job-1']);
    expect(larry.results[0]).toMatchObject({ type: 'failed', jobId: 'job-1' });
  });
});

describe('send-text', () => {
  const TEXT = 'Link: https://example.test/profile?ts=fake-token';

  it('sends the text as a private message to every client holding the UID, then applied and an ack', async () => {
    const first = teamspeak.enterClient(UID, 'Alpha');
    const second = teamspeak.enterClient(UID, 'Alpha on a laptop');
    teamspeak.enterClient(OTHER_UID, 'Bravo');
    larry.enqueue({ jobId: 'job-1', type: 'send-text', uid: UID, text: TEXT });
    start();
    await vi.advanceTimersByTimeAsync(100);

    expect(teamspeak.messages).toEqual([
      { clientId: first, text: TEXT },
      { clientId: second, text: TEXT },
    ]);
    expect(larry.results).toEqual([{ type: 'applied', jobId: 'job-1' }]);
    expect(larry.acked).toEqual(['job-1']);
  });

  it('sends nothing to a client ID TeamSpeak has since handed to another UID', async () => {
    const clientId = teamspeak.enterClient(UID, 'Alpha');
    teamspeak.leaveClient(clientId);
    teamspeak.enterClient(OTHER_UID, 'Bravo', { clientId });
    larry.enqueue({ jobId: 'job-1', type: 'send-text', uid: UID, text: TEXT });
    start();
    await vi.advanceTimersByTimeAsync(100);

    expect(teamspeak.messages).toEqual([]);
    expect(larry.results).toEqual([{ type: 'failed', jobId: 'job-1', error: 'not connected' }]);
  });

  it('fails a UID no client holds with "not connected" and acks it rather than retrying', async () => {
    larry.enqueue({ jobId: 'job-1', type: 'send-text', uid: UID, text: TEXT });
    start();
    await vi.advanceTimersByTimeAsync(100);

    expect(teamspeak.messages).toEqual([]);
    expect(larry.results).toEqual([{ type: 'failed', jobId: 'job-1', error: 'not connected' }]);
    expect(larry.acked).toEqual(['job-1']);
    expect(larry.retried).toEqual([]);
  });

  it('fails a job with no uid (the old shape) with "no uid" and acks it, sending nothing', async () => {
    const clientId = teamspeak.enterClient(UID, 'Alpha');
    larry.enqueue({ jobId: 'job-1', type: 'send-text', clientId, text: TEXT } as never);
    start();
    await vi.advanceTimersByTimeAsync(100);

    expect(teamspeak.messages).toEqual([]);
    expect(teamspeak.commands).toEqual([]);
    expect(larry.results).toEqual([{ type: 'failed', jobId: 'job-1', error: 'no uid' }]);
    expect(larry.acked).toEqual(['job-1']);
    expect(larry.retried).toEqual([]);
  });

  it('asks for a retry when ServerQuery refuses the lookup', async () => {
    teamspeak.enterClient(UID, 'Alpha');
    teamspeak.failNextCommand = new QueryError('2568', 'insufficient client permissions');
    larry.enqueue({ jobId: 'job-1', type: 'send-text', uid: UID, text: TEXT });
    start();
    await vi.advanceTimersByTimeAsync(100);

    expect(teamspeak.messages).toEqual([]);
    expect(larry.retried).toEqual(['job-1']);
    expect(larry.results[0]).toMatchObject({ type: 'failed', jobId: 'job-1', error: 'ServerQuery error 2568: insufficient client permissions' });
  });
});

describe('polling', () => {
  it('pulls again at once after jobs came back, and every 3 seconds when none did', async () => {
    teamspeak.addClient(UID, '41');
    larry.enqueue({ jobId: 'job-1', type: 'set-groups', uid: UID, add: [10], remove: [] });
    start();
    await vi.advanceTimersByTimeAsync(100);
    // One pull that found the job, one straight after that found nothing.
    expect(larry.pullCount()).toBe(2);

    await vi.advanceTimersByTimeAsync(2_800);
    expect(larry.pullCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(200);
    expect(larry.pullCount()).toBe(3);

    larry.enqueue({ jobId: 'job-2', type: 'set-groups', uid: UID, add: [11], remove: [] });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(teamspeak.groupsOf(UID)).toEqual([10, 11]);
  });
});

describe('larry unreachable', () => {
  it('backs off from 1 second doubling to 60, keeps its ServerQuery connection, and picks up again', async () => {
    larry.down = true;
    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(teamspeak.connected).toBe(true);
    expect(larry.pullCount()).toBe(1);

    // Retries after 1, 2, 4, 8, 16, 32, 60, 60 seconds.
    const waits = [1, 2, 4, 8, 16, 32, 60, 60];
    for (const [index, seconds] of waits.entries()) {
      await vi.advanceTimersByTimeAsync(seconds * 1000 - 100);
      expect(larry.pullCount()).toBe(index + 1);
      await vi.advanceTimersByTimeAsync(100);
      expect(larry.pullCount()).toBe(index + 2);
    }
    expect(teamspeak.connected).toBe(true);
    expect(teamspeak.logins).toBe(1);

    teamspeak.addClient(UID, '41');
    larry.enqueue({ jobId: 'job-1', type: 'set-groups', uid: UID, add: [10], remove: [] });
    larry.down = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(larry.acked).toEqual(['job-1']);

    // Back to the 3-second poll once larry answers.
    const pulls = larry.pullCount();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(larry.pullCount()).toBe(pulls + 1);
  });

  it('leaves a job whose ack does not reach larry for its lease to bring back', async () => {
    teamspeak.addClient(UID, '41');
    larry.enqueue({ jobId: 'job-1', type: 'set-groups', uid: UID, add: [10], remove: [] });
    const realFetch = larry.fetch;
    let failAcks = true;
    const larryClient = createLarry({
      url: LARRY_URL,
      secret: LARRY_SECRET,
      fetch: async (input, init) => {
        if (failAcks && String(input).endsWith('/jobs/ack')) throw new TypeError('fetch failed');
        return realFetch(input, init);
      },
    });
    bot = startBot({ connect: teamspeak.connect, larry: larryClient, log: (line) => logs.push(line) });
    await vi.advanceTimersByTimeAsync(100);
    expect(larry.acked).toEqual([]);
    expect(larry.waiting).toHaveLength(1);

    failAcks = false;
    larry.expireLeases();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(larry.acked).toEqual(['job-1']);
    expect(teamspeak.groupsOf(UID)).toEqual([10]);
  });
});
