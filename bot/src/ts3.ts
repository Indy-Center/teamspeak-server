import { QueryProtocol, ResponseError, TeamSpeak } from 'ts3-nodejs-library';
import type { TeamSpeakQuery } from 'ts3-nodejs-library/lib/transport/TeamSpeakQuery.js';
import type { Log } from './bot.js';
import { QUERY_ERRORS, QueryError, isQueryError, type ConnectQuery, type QuerySession } from './serverquery.js';

/** `client_type` of a query client; a regular client is 0. */
const QUERY_CLIENT_TYPE = '1';
/** `sendtextmessage` targetmode for one client. */
const TEXT_TO_CLIENT = 1;
/** `servergroupadd` type for a regular group (0 is a template, 2 a query group). */
const REGULAR_GROUP = 1;
/** The virtual server the bot works on. */
const VIRTUAL_SERVER = '1';
/** How long connecting, or one command, may take before the connection is given up as broken. */
export const COMMAND_TIMEOUT_MS = 30_000;

/**
 * ServerQuery through ts3-nodejs-library, over the raw protocol. Each call to the returned function
 * opens a new connection; the bot does its own reconnecting, so the library's isn't used.
 */
export function ts3Connector(options: { host: string; port: number; user: string; password: string; log: Log }): ConnectQuery {
  return async () => {
    const teamspeak = new TeamSpeak({
      host: options.host,
      queryport: options.port,
      protocol: QueryProtocol.RAW,
      autoConnect: false,
      keepAlive: true,
    });
    teamspeak.on('flooding', () => options.log('ServerQuery: flood protection is slowing commands down'));
    try {
      await withTimeout(teamspeak, 'connecting', async () => {
        await teamspeak.connect();
        await teamspeak.login(options.user, options.password);
        await teamspeak.useBySid(VIRTUAL_SERVER);
        // Server events (a client entering) are per connection: subscribe on every new one.
        await teamspeak.registerEvent('server');
      });
    } catch (error) {
      teamspeak.forceQuit();
      throw toQueryError(error);
    }
    // After connect() has removed its own listener, an `error` event with none would throw.
    teamspeak.on('error', (error) => options.log(`ServerQuery: ${error.message}`));
    return session(teamspeak);
  };
}

function session(teamspeak: TeamSpeak): QuerySession {
  let closed = false;
  // The library leaves a command pending for ever if the connection closes under it, so each command
  // also ends when the connection does.
  const lostConnection = new Promise<never>((_, reject) => {
    teamspeak.once('close', () => {
      closed = true;
      reject(new Error('ServerQuery connection closed'));
    });
  });
  lostConnection.catch(() => undefined);

  const run = async <T>(command: () => Promise<T>): Promise<T> => {
    if (closed) throw new Error('ServerQuery connection closed');
    try {
      return await withTimeout(teamspeak, 'command', () => Promise.race([command(), lostConnection]));
    } catch (error) {
      throw toQueryError(error);
    }
  };

  return {
    async databaseId(uid) {
      const { cldbid } = await run(() => teamspeak.clientGetDbidFromUid(uid));
      return cldbid;
    },
    async addServerGroup(databaseId, group) {
      await run(() => teamspeak.serverGroupAddClient(databaseId, String(group)));
    },
    async removeServerGroup(databaseId, group) {
      await run(() => teamspeak.serverGroupDelClient(databaseId, String(group)));
    },
    async groupMembers(group) {
      try {
        const members = await run(() => teamspeak.serverGroupClientList(String(group)));
        return members.map((member) => ({ uid: member.clientUniqueIdentifier, databaseId: member.cldbid }));
      } catch (error) {
        // TeamSpeak answers an empty group with "empty result set".
        if (error instanceof QueryError && error.id === QUERY_ERRORS.emptyResult) return [];
        throw error;
      }
    },
    async groupsOfClient(databaseId) {
      const groups = await run(() => teamspeak.serverGroupsByClientId(databaseId));
      return groups.map((entry) => Number(entry.sgid));
    },
    async connectedUids() {
      const clients = await run(() => teamspeak.execute<TeamSpeakQuery.Response>('clientlist', ['-uid']));
      return [clients].flat().filter((client) => String(client['clientType']) !== QUERY_CLIENT_TYPE).map((client) => String(client['clientUniqueIdentifier']));
    },
    async clientIds(uid) {
      try {
        const clients = await run(() => teamspeak.clientGetIds(uid));
        return clients.map((client) => Number(client.clid));
      } catch (error) {
        // TeamSpeak answers a UID no client holds with "database empty result set".
        if (isQueryError(error, QUERY_ERRORS.emptyResult)) return [];
        throw error;
      }
    },
    async sendText(clientId, text) {
      await run(() => teamspeak.execute('sendtextmessage', { target: String(clientId), targetmode: TEXT_TO_CLIENT, msg: text }));
    },
    async serverGroups() {
      // Raw, rather than the library's serverGroupList, which keeps group objects in a cache.
      const groups = await run(() => teamspeak.execute<TeamSpeakQuery.Response>('servergrouplist'));
      return [groups].flat().map((group) => ({ sgid: Number(group['sgid']), name: String(group['name']), sortId: Number(group['sortid']) }));
    },
    async createServerGroup(name) {
      const created = await run(() => teamspeak.execute<TeamSpeakQuery.Response>('servergroupadd', { name, type: REGULAR_GROUP }));
      return Number([created].flat()[0]?.['sgid']);
    },
    async renameServerGroup(group, name) {
      await run(() => teamspeak.serverGroupRename(String(group), name));
    },
    async deleteServerGroup(group) {
      await run(() => teamspeak.serverGroupDel(String(group), true));
    },
    async groupPermissions(group) {
      try {
        const permissions = await run(() => teamspeak.execute<TeamSpeakQuery.Response>('servergrouppermlist', { sgid: String(group) }, ['-permsid']));
        return Object.fromEntries([permissions].flat().map((permission) => [String(permission['permsid']), Number(permission['permvalue'])]));
      } catch (error) {
        // TeamSpeak answers a group holding no permissions with "database empty result set".
        if (isQueryError(error, QUERY_ERRORS.emptyResult)) return {};
        throw error;
      }
    },
    async setGroupPermissions(group, permissions) {
      const entries = Object.entries(permissions).map(([permsid, permvalue]) => ({ permsid, permvalue, permnegated: 0, permskip: 0 }));
      if (entries.length === 0) return;
      // One command for them all: `servergroupaddperm sgid=.. permsid=.. permvalue=.. ...|permsid=..`.
      await run(() => teamspeak.execute('servergroupaddperm', { sgid: String(group) }, entries));
    },
    onClientEnter(listener) {
      teamspeak.on('clientconnect', ({ client }) => {
        if (String(client.type) === QUERY_CLIENT_TYPE) return;
        listener({ uid: client.uniqueIdentifier, clientId: Number(client.clid), nickname: client.nickname });
      });
    },
    onClose(listener) {
      teamspeak.once('close', () => listener());
    },
    async quit() {
      // `quit` is sent only on an open connection, and the socket is closed after it either way.
      if (!closed) await run(() => teamspeak.quit()).catch(() => undefined);
      teamspeak.forceQuit();
    },
  };
}

/** Runs `work`, giving up after COMMAND_TIMEOUT_MS and closing the connection, which is then of no use. */
async function withTimeout<T>(teamspeak: TeamSpeak, what: string, work: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      teamspeak.forceQuit();
      reject(new Error(`ServerQuery ${what} timed out after ${COMMAND_TIMEOUT_MS / 1000} s`));
    }, COMMAND_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function toQueryError(error: unknown): unknown {
  return error instanceof ResponseError ? new QueryError(String(error.id), error.msg, error.failedPermid) : error;
}
