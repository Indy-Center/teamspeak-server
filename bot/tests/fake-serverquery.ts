import { QUERY_ERRORS, QueryError, type ConnectQuery, type QuerySession } from '../src/serverquery.js';

type Client = { databaseId: string; groups: Set<number> };
type Group = { name: string; permissions: Record<string, number> };

/**
 * A fake TeamSpeak server behind ServerQuery. It answers the commands the bot uses with TeamSpeak's
 * own error ids, can refuse logins or be unreachable, and can drop its open connection.
 */
export class FakeTeamSpeak {
  private readonly clients = new Map<string, Client>();
  private open: FakeSession | null = null;
  /** Connection attempts, successful or not. */
  attempts = 0;
  /** Successful logins. */
  logins = 0;
  /** Permissions the bot may not set on a group: a `servergroupaddperm` naming one fails with 2570. */
  refusedPermissions = new Set<string>();
  /** The next this-many connection attempts are refused at login. */
  refuseLogins = 0;
  /** While true, connection attempts fail as if the server isn't up. */
  unreachable = false;
  /** The next command fails with this error (once). */
  failNextCommand: QueryError | null = null;
  /** The first command starting with `prefix` fails with `error` (once). */
  failCommand: { prefix: string; error: QueryError } | null = null;
  /** Every command run, in order, as `name args`. */
  readonly commands: string[] = [];

  addClient(uid: string, databaseId: string, groups: number[] = []): void {
    this.clients.set(uid, { databaseId, groups: new Set(groups) });
  }

  /** Server groups by sgid: each a name and its permissions; its sort id is its `i_group_sort_id`. */
  private readonly serverGroups = new Map<number, Group>();
  private nextSgid = 100;

  /** A server group already on the server. */
  addGroup(sgid: number, name: string, permissions: Record<string, number> = {}): void {
    this.serverGroups.set(sgid, { name, permissions: { ...permissions } });
    this.nextSgid = Math.max(this.nextSgid, sgid + 1);
  }

  /** Every server group, by sgid, as the tests read them. */
  groups(): { sgid: number; name: string; permissions: Record<string, number> }[] {
    return [...this.serverGroups].sort(([a], [b]) => a - b).map(([sgid, group]) => ({ sgid, name: group.name, permissions: { ...group.permissions } }));
  }

  /** @internal */
  group(sgid: number): Group {
    const group = this.serverGroups.get(sgid);
    if (!group) throw new QueryError('2560', 'invalid group ID');
    return group;
  }

  /** @internal */
  listGroups(): { sgid: number; name: string; sortId: number }[] {
    return this.groups().map(({ sgid, name, permissions }) => ({ sgid, name, sortId: permissions['i_group_sort_id'] ?? 0 }));
  }

  /** @internal TeamSpeak refuses a second group of the same name. */
  nameFree(name: string): void {
    if ([...this.serverGroups.values()].some((group) => group.name === name)) throw new QueryError('1282', 'database duplicate entry');
  }

  /** @internal */
  createGroup(name: string): number {
    this.nameFree(name);
    const sgid = this.nextSgid++;
    this.serverGroups.set(sgid, { name, permissions: {} });
    return sgid;
  }

  /** @internal */
  deleteGroup(sgid: number): void {
    this.group(sgid);
    this.serverGroups.delete(sgid);
    for (const client of this.clients.values()) client.groups.delete(sgid);
  }

  /** Marks a known client as connected now. */
  connectClient(uid: string): void {
    this.online.push({ uid, query: false });
  }

  /** A query client connected now (it has no database entry the sync cares about). */
  connectQueryClient(uid: string): void {
    this.online.push({ uid, query: true });
  }

  /** @internal */
  readonly online: { uid: string; query: boolean }[] = [];

  /** Private messages sent, by client ID. */
  readonly messages: { clientId: number; text: string }[] = [];
  /** Clients present now, and so can be messaged: client ID -> UID. */
  private readonly present = new Map<number, string>();
  private nextClientId = 5;

  /**
   * A client enters the server now: the open connection, if any, is told (as `notifycliententerview`
   * does for a subscribed one). Returns its client ID: the next unused one, or `clientId`, as TeamSpeak
   * hands a freed client ID to the next client that joins.
   */
  enterClient(uid: string, nickname: string, options: { query?: boolean; clientId?: number } = {}): number {
    const clientId = options.clientId ?? this.nextClientId++;
    if (this.present.has(clientId)) throw new Error(`client ID ${clientId} is in use`);
    const query = options.query ?? false;
    this.online.push({ uid, query });
    this.present.set(clientId, uid);
    this.open?.enter(query, { uid, clientId, nickname });
    return clientId;
  }

  /** The client with this ID leaves the server, freeing its ID. */
  leaveClient(clientId: number): void {
    const uid = this.present.get(clientId);
    this.present.delete(clientId);
    const at = this.online.findIndex((client) => client.uid === uid);
    if (at >= 0) this.online.splice(at, 1);
  }

  /** @internal The client IDs present holding `uid`, as `clientgetids` finds them. */
  clientIdsOf(uid: string): number[] {
    return [...this.present].filter(([, holder]) => holder === uid).map(([clientId]) => clientId);
  }

  /** @internal */
  deliver(clientId: number, text: string): void {
    if (!this.present.has(clientId)) throw new QueryError('512', 'invalid clientID');
    this.messages.push({ clientId, text });
  }

  groupsOf(uid: string): number[] {
    return [...(this.clients.get(uid)?.groups ?? [])].sort((a, b) => a - b);
  }

  get connected(): boolean {
    return this.open !== null;
  }

  /** Closes the open connection from the server's side, as a restart or a network drop does. */
  dropConnection(): void {
    const session = this.open;
    this.open = null;
    session?.close();
  }

  readonly connect: ConnectQuery = async () => {
    this.attempts += 1;
    if (this.unreachable) throw new Error('connect ECONNREFUSED 172.30.10.10:10011');
    if (this.refuseLogins > 0) {
      this.refuseLogins -= 1;
      throw new QueryError('520', 'invalid loginname or password');
    }
    this.logins += 1;
    const session = new FakeSession(this);
    this.open = session;
    return session;
  };

  /** @internal Runs one command for a session. */
  run(session: FakeSession, command: string, action: () => void): void {
    if (session !== this.open) throw new Error('connection closed');
    this.commands.push(command);
    const failure = this.failNextCommand;
    if (failure) {
      this.failNextCommand = null;
      throw failure;
    }
    if (this.failCommand && command.startsWith(this.failCommand.prefix)) {
      const { error } = this.failCommand;
      this.failCommand = null;
      throw error;
    }
    action();
  }

  /** @internal */
  client(uid: string): Client {
    const client = this.clients.get(uid);
    if (!client) throw new QueryError(QUERY_ERRORS.emptyResult, 'database empty result set');
    return client;
  }

  /** @internal */
  members(group: number): { uid: string; databaseId: string }[] {
    return [...this.clients].filter(([, client]) => client.groups.has(group)).map(([uid, client]) => ({ uid, databaseId: client.databaseId }));
  }

  /** @internal */
  byDatabaseId(databaseId: string): Client {
    for (const client of this.clients.values()) if (client.databaseId === databaseId) return client;
    throw new QueryError(QUERY_ERRORS.emptyResult, 'database empty result set');
  }

  /** @internal */
  closed(session: FakeSession): void {
    if (this.open === session) this.open = null;
  }
}

class FakeSession implements QuerySession {
  private listeners: (() => void)[] = [];
  private isClosed = false;

  constructor(private readonly server: FakeTeamSpeak) {}

  async databaseId(uid: string): Promise<string> {
    let id = '';
    this.server.run(this, `clientgetdbidfromuid ${uid}`, () => {
      id = this.server.client(uid).databaseId;
    });
    return id;
  }

  async addServerGroup(databaseId: string, group: number): Promise<void> {
    this.server.run(this, `servergroupaddclient ${group} ${databaseId}`, () => {
      const client = this.server.byDatabaseId(databaseId);
      if (client.groups.has(group)) throw new QueryError(QUERY_ERRORS.duplicateEntry, 'duplicate entry');
      client.groups.add(group);
    });
  }

  async removeServerGroup(databaseId: string, group: number): Promise<void> {
    this.server.run(this, `servergroupdelclient ${group} ${databaseId}`, () => {
      const client = this.server.byDatabaseId(databaseId);
      if (!client.groups.has(group)) throw new QueryError(QUERY_ERRORS.notInGroup, 'empty result set');
      client.groups.delete(group);
    });
  }

  async groupMembers(group: number): Promise<{ uid: string; databaseId: string }[]> {
    let members: { uid: string; databaseId: string }[] = [];
    this.server.run(this, `servergroupclientlist ${group}`, () => {
      members = this.server.members(group);
    });
    return members;
  }

  async groupsOfClient(databaseId: string): Promise<number[]> {
    let groups: number[] = [];
    this.server.run(this, `servergroupsbyclientid ${databaseId}`, () => {
      groups = [...this.server.byDatabaseId(databaseId).groups].sort((a, b) => a - b);
    });
    return groups;
  }

  async connectedUids(): Promise<string[]> {
    let uids: string[] = [];
    this.server.run(this, 'clientlist', () => {
      uids = this.server.online.filter((client) => !client.query).map((client) => client.uid);
    });
    return uids;
  }

  async clientIds(uid: string): Promise<number[]> {
    let ids: number[] = [];
    this.server.run(this, `clientgetids ${uid}`, () => {
      ids = this.server.clientIdsOf(uid);
    });
    return ids;
  }

  async sendText(clientId: number, text: string): Promise<void> {
    this.server.run(this, `sendtextmessage ${clientId} ${text}`, () => this.server.deliver(clientId, text));
  }

  async serverGroups(): Promise<{ sgid: number; name: string; sortId: number }[]> {
    let groups: { sgid: number; name: string; sortId: number }[] = [];
    this.server.run(this, 'servergrouplist', () => {
      groups = this.server.listGroups();
    });
    return groups;
  }

  async createServerGroup(name: string): Promise<number> {
    let sgid = 0;
    this.server.run(this, `servergroupadd ${name}`, () => {
      sgid = this.server.createGroup(name);
    });
    return sgid;
  }

  async deleteServerGroup(group: number): Promise<void> {
    this.server.run(this, `servergroupdel ${group}`, () => this.server.deleteGroup(group));
  }

  async groupPermissions(group: number): Promise<Record<string, number>> {
    let permissions: Record<string, number> = {};
    this.server.run(this, `servergrouppermlist ${group}`, () => {
      permissions = { ...this.server.group(group).permissions };
    });
    return permissions;
  }

  async setGroupPermissions(group: number, permissions: Record<string, number>): Promise<void> {
    const list = Object.entries(permissions).map(([name, value]) => `${name}=${value}`).join(' ');
    this.server.run(this, `servergroupaddperm ${group} ${list}`, () => {
      // As TeamSpeak does: one permission the bot may not set refuses the whole command, naming none.
      if (Object.keys(permissions).some((name) => this.server.refusedPermissions.has(name))) throw new QueryError('2570', 'insufficient permission modify power');
      Object.assign(this.server.group(group).permissions, permissions);
    });
  }

  private enterListeners: Parameters<QuerySession['onClientEnter']>[0][] = [];

  onClientEnter(listener: Parameters<QuerySession['onClientEnter']>[0]): void {
    this.enterListeners.push(listener);
  }

  /** @internal The server's enter notification; the real adapter drops query clients itself. */
  enter(query: boolean, client: { uid: string; clientId: number; nickname: string }): void {
    if (query) return;
    for (const listener of this.enterListeners) listener(client);
  }

  onClose(listener: () => void): void {
    this.listeners.push(listener);
  }

  async quit(): Promise<void> {
    this.server.closed(this);
    this.close();
  }

  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    for (const listener of this.listeners) listener();
  }
}
