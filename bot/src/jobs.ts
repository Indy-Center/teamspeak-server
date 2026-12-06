import { QUERY_ERRORS, QueryError, isQueryError, type QuerySession, type ServerGroup } from './serverquery.js';
import type { TsJob, TsResult } from './teamspeak-shape.js';

/**
 * Server groups the sync never touches: 1 Guest Server Query, 2 Admin Server Query, 6 Server Admin,
 * 8 Guest (the default group) and 27 teamspeak-bot's own. The same list as indy-larry's `ADMIN_GROUPS`
 * (`worker/src/mapping.ts`), which refuses them in the mapping; this is the second guard.
 */
export const ADMIN_GROUPS: readonly number[] = [1, 2, 6, 8, 27];

/** What happens to a job once it has been tried: acked (done for good) or retried, and its result. */
export type Outcome = { jobId: string; ack: boolean; result: TsResult };

/**
 * Applies one job over ServerQuery. Success acks it with `applied`. A UID TeamSpeak doesn't know is
 * acked as `failed: unknown uid`, since trying again can't help, as is a `send-text` no client can
 * receive (`not connected`, `no uid`). Any other error asks larry for a
 * retry, with the error in a `failed` result.
 */
export async function applyJob(session: QuerySession, job: TsJob): Promise<Outcome> {
  const { jobId } = job;
  try {
    switch (job.type) {
      case 'set-groups':
        return (await setGroups(session, job)) ?? { jobId, ack: true, result: { type: 'applied', jobId } };
      case 'set-position-group':
        return (await setPositionGroup(session, job)) ?? { jobId, ack: true, result: { type: 'applied', jobId } };
      case 'report-accounts':
        return { jobId, ack: true, result: await reportAccounts(session, job.groups) };
      case 'send-text':
        return await sendText(session, job);
      case 'sync-position-groups':
        return await syncPositionGroups(session, job);
      default:
        return retry(jobId, `unknown job type: ${(job as { type: unknown }).type}`);
    }
  } catch (error) {
    return retry(jobId, describeError(error));
  }
}

async function setGroups(session: QuerySession, job: Extract<TsJob, { type: 'set-groups' }>): Promise<Outcome | undefined> {
  // The sync never touches an admin group, whatever larry asks.
  const admin = [...job.add, ...job.remove].find((group) => ADMIN_GROUPS.includes(group));
  if (admin !== undefined) {
    return giveUp(job.jobId, `admin group ${admin}`);
  }
  let databaseId: string;
  try {
    databaseId = await session.databaseId(job.uid);
  } catch (error) {
    if (isQueryError(error, QUERY_ERRORS.emptyResult)) {
      return giveUp(job.jobId, 'unknown uid');
    }
    throw error;
  }
  // A group the client already has, or no longer has, is already as the job asks.
  for (const group of job.add) {
    await during(`adding group ${group}`, tolerate(session.addServerGroup(databaseId, group), QUERY_ERRORS.duplicateEntry));
  }
  for (const group of job.remove) {
    await during(`removing group ${group}`, tolerate(session.removeServerGroup(databaseId, group), QUERY_ERRORS.notInGroup));
  }
  return undefined;
}

/**
 * Gives the member exactly one of `positionGroups` (`sgid`), or none when `sgid` is null, by database ID so a
 * member who is offline has it when they connect. Other groups are left alone.
 */
async function setPositionGroup(session: QuerySession, job: Extract<TsJob, { type: 'set-position-group' }>): Promise<Outcome | undefined> {
  const admin = [job.sgid, ...job.positionGroups].find((group) => group !== null && ADMIN_GROUPS.includes(group));
  if (admin !== undefined) return giveUp(job.jobId, `admin group ${admin}`);
  if (job.sgid !== null && !job.positionGroups.includes(job.sgid)) return giveUp(job.jobId, `not a position group: ${job.sgid}`);
  let databaseId: string;
  try {
    databaseId = await session.databaseId(job.uid);
  } catch (error) {
    if (isQueryError(error, QUERY_ERRORS.emptyResult)) return giveUp(job.jobId, 'unknown uid');
    throw error;
  }
  // One read, then a command only for what differs: there are hundreds of position groups. A job pulled
  // again can race, so both commands still count already-done as done.
  const held = await session.groupsOfClient(databaseId);
  for (const group of job.positionGroups) {
    if (group === job.sgid || !held.includes(group)) continue;
    await during(`removing group ${group}`, tolerate(session.removeServerGroup(databaseId, group), QUERY_ERRORS.notInGroup));
  }
  if (job.sgid !== null && !held.includes(job.sgid)) {
    await during(`adding group ${job.sgid}`, tolerate(session.addServerGroup(databaseId, job.sgid), QUERY_ERRORS.duplicateEntry));
  }
  return undefined;
}

/**
 * The power a client needs to add a member to a position group, remove one, or change the group:
 * teamspeak-bot's own, so only the bot gives position groups (admin groups need more).
 */
const POSITION_GROUP_POWER = 50;

/** What every position group holds: its place in the order (talk power, sort id) and its name shown in the tree. */
function positionPermissions(talkPower: number, sortId: number): Record<string, number> {
  return {
    i_client_talk_power: talkPower,
    i_group_sort_id: sortId,
    i_group_show_name_in_tree: 1,
    i_group_needed_member_add_power: POSITION_GROUP_POWER,
    i_group_needed_member_remove_power: POSITION_GROUP_POWER,
    i_group_needed_modify_power: POSITION_GROUP_POWER,
  };
}

/** What TeamSpeak itself gives every group it creates, so a group this job made holds it without the job setting it. */
const SERVER_GIVEN: readonly string[] = ['b_group_is_permanent'];

/**
 * Whether `group`, not in the job's `known` but named by one of its tags, is one this job made on an
 * earlier try (a lease re-pull, or a retry after an error part-way) and so may be taken over: not an
 * admin group, no members, and no permission but the position permissions and what TeamSpeak gives
 * every new group (SERVER_GIVEN), with the needed powers at POSITION_GROUP_POWER where set. None at all counts, as a try can stop between create and set.
 * Resolves the group's permissions if so, else why not, for the job's error.
 */
async function adoptable(session: QuerySession, group: ServerGroup): Promise<{ held: Record<string, number> } | { refused: string }> {
  if (ADMIN_GROUPS.includes(group.sgid)) return { refused: 'it is an admin group' };
  const members = await during(`reading group ${group.sgid}'s members`, session.groupMembers(group.sgid));
  if (members.length > 0) return { refused: `it has ${members.length} ${members.length === 1 ? 'member' : 'members'}` };
  const held = await during(`reading group ${group.sgid}'s permissions`, session.groupPermissions(group.sgid));
  const position = positionPermissions(0, 0);
  for (const [name, value] of Object.entries(held)) {
    if (SERVER_GIVEN.includes(name)) continue;
    if (!(name in position)) return { refused: `it holds ${name} = ${value}, which no position group does` };
    if (name.startsWith('i_group_needed_') && value !== POSITION_GROUP_POWER) return { refused: `its ${name} is ${value}, not ${POSITION_GROUP_POWER}` };
  }
  return { held };
}

/**
 * Makes the position groups match `job.tags`, in order. A group is a position group if `job.known`
 * names it, so any other group is never renamed, changed or deleted, except one `adoptable` finds this
 * job made on an earlier try, which is taken over for its tag. A known group named by a tag keeps it;
 * each other tag gets a new group; a known group no tag names is deleted, never renamed, so no member
 * is left showing another position's tag. Only what differs is changed, so a re-run with the same groups only reads.
 */
async function syncPositionGroups(session: QuerySession, job: Extract<TsJob, { type: 'sync-position-groups' }>): Promise<Outcome> {
  const { jobId, tags, known } = job;
  const admin = known.find((group) => ADMIN_GROUPS.includes(group));
  if (admin !== undefined) return giveUp(jobId, `admin group ${admin}`);

  const groups = await during('listing server groups', session.serverGroups());
  // A known sgid that is no longer on the server drops out here.
  const ours = groups.filter((group) => known.includes(group.sgid));
  const others = groups.filter((group) => !known.includes(group.sgid));

  const wanted = new Set(tags);
  const kept = new Map<string, ServerGroup>();
  for (const group of ours) if (wanted.has(group.name) && !kept.has(group.name)) kept.set(group.name, group);
  const leftover = ours.filter((group) => kept.get(group.name) !== group);

  // A tag the server already gives a group the job doesn't name: taken over only if it can be nothing but
  // a position group an earlier try of this job made; otherwise refused, changing nothing.
  const adopted = new Map<string, { group: ServerGroup; held: Record<string, number> }>();
  for (const tag of tags) {
    const taken = kept.has(tag) ? undefined : others.find((group) => group.name === tag);
    if (!taken) continue;
    const answer = await adoptable(session, taken);
    if ('refused' in answer) return giveUp(jobId, `name taken: ${tag} (sgid ${taken.sgid}): ${answer.refused}`);
    adopted.set(tag, { group: taken, held: answer.held });
  }

  // Position groups come after every other group in the group list (TeamSpeak lists lower sort ids first),
  // in the tags' order; a group taken over counts as one of them.
  const adoptedSgids = new Set([...adopted.values()].map(({ group }) => group.sgid));
  const firstSortId = Math.max(0, ...others.filter((group) => !adoptedSgids.has(group.sgid)).map((group) => group.sortId)) + 1;
  const result: { tag: string; sgid: number }[] = [];
  for (const [index, tag] of tags.entries()) {
    let sgid = kept.get(tag)?.sgid ?? adopted.get(tag)?.group.sgid;
    let held = adopted.get(tag)?.held;
    if (sgid === undefined) {
      sgid = await during(`creating group ${tag}`, session.createServerGroup(tag));
      held = {}; // A new group holds none of them yet.
    }
    const current = held ?? (await during(`reading group ${sgid}'s permissions`, session.groupPermissions(sgid)));
    const wantedPermissions = positionPermissions(tags.length - index, firstSortId + index);
    const changes = Object.fromEntries(Object.entries(wantedPermissions).filter(([name, value]) => current[name] !== value));
    await setPermissions(session, sgid, changes);
    result.push({ tag, sgid });
  }
  for (const group of leftover) await during(`deleting group ${group.sgid}`, session.deleteServerGroup(group.sgid));

  return { jobId, ack: true, result: { type: 'position-groups', jobId, groups: result } };
}

/**
 * Sets `changes` on the group in one command. TeamSpeak refuses the whole command without always saying
 * which permission it refused, so when it does, each is set on its own: the ones allowed are set, and
 * the error names the first one refused and the value it was to get.
 */
async function setPermissions(session: QuerySession, sgid: number, changes: Record<string, number>): Promise<void> {
  const entries = Object.entries(changes);
  if (entries.length === 0) return;
  try {
    await session.setGroupPermissions(sgid, changes);
    return;
  } catch (error) {
    if (!(error instanceof QueryError)) throw error;
  }
  for (const [name, value] of entries) {
    await during(`setting group ${sgid}'s ${name} to ${value}`, session.setGroupPermissions(sgid, { [name]: value }));
  }
}

/** A ServerQuery error from `command` says what the bot was doing, so the log names the group. */
async function during<T>(what: string, command: Promise<T>): Promise<T> {
  try {
    return await command;
  } catch (error) {
    if (error instanceof QueryError) throw new QueryError(error.id, error.message, error.failedPermid, what);
    throw error;
  }
}

/**
 * Messages every client holding the job's UID now, looked up just before sending. A UID no client holds
 * (the person has left) is acked as `failed: not connected`, and a job without a UID (the shape before
 * send-by-UID) as `failed: no uid`: trying again can't help either.
 */
async function sendText(session: QuerySession, job: Extract<TsJob, { type: 'send-text' }>): Promise<Outcome> {
  const { jobId } = job;
  if (typeof job.uid !== 'string' || job.uid === '') return giveUp(jobId, 'no uid');
  let sent = 0;
  for (const clientId of await session.clientIds(job.uid)) {
    // A client that left between the lookup and the message is skipped.
    if (await tolerate(session.sendText(clientId, job.text), QUERY_ERRORS.invalidClientId)) sent += 1;
  }
  if (sent === 0) return giveUp(jobId, 'not connected');
  return { jobId, ack: true, result: { type: 'applied', jobId } };
}

/** Every client holding one of `groups`, with all its groups, and who is connected now. */
async function reportAccounts(session: QuerySession, groups: number[]): Promise<TsResult> {
  const clients = new Map<string, string>(); // database ID -> UID
  for (const group of groups) {
    for (const member of await session.groupMembers(group)) clients.set(member.databaseId, member.uid);
  }
  const holders: { uid: string; groups: number[] }[] = [];
  for (const [databaseId, uid] of clients) {
    holders.push({ uid, groups: await session.groupsOfClient(databaseId) });
  }
  return { type: 'accounts', holders, connected: await session.connectedUids() };
}

/** Runs `command`, counting TeamSpeak's `errorId` as done. Resolves whether the command itself succeeded. */
async function tolerate(command: Promise<void>, errorId: string): Promise<boolean> {
  try {
    await command;
    return true;
  } catch (error) {
    if (!isQueryError(error, errorId)) throw error;
    return false;
  }
}

/** A `failed` job acked for good, since trying again can't help. */
function giveUp(jobId: string, error: string): Outcome {
  return { jobId, ack: true, result: { type: 'failed', jobId, error } };
}

function retry(jobId: string, error: string): Outcome {
  return { jobId, ack: false, result: { type: 'failed', jobId, error } };
}

export function describeError(error: unknown): string {
  if (error instanceof QueryError) {
    const permission = error.failedPermid === undefined ? '' : ` (failed_permid ${error.failedPermid})`;
    return `ServerQuery error ${error.id}: ${error.message}${permission}${error.during ? `, ${error.during}` : ''}`;
  }
  return error instanceof Error ? error.message : String(error);
}
