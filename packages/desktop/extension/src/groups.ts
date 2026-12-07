import type { GroupIdentity, GroupInventory, LifecycleSettings } from "./generated/types.gen.js";

const STORAGE = "ownedGroups";
// The v0.2.12 membership mixed creation proof with inferred popup ownership.
const MEMBERS = "createdGroupMembers";
const ANCHORS = "createdGroupAnchors";
const CLOSED = "closedGroupGenerations";
const PAGE = "group.html";
const validDevice = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value);
const validProject = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,47}$/.test(value);
type Binding = {
  identity: GroupIdentity;
  group: number;
  anchor: number;
  live: boolean;
  finishing?: Promise<void>;
};
type OwnershipEvent =
  | "group_created"
  | "tab_created"
  | "orphaned"
  | "quarantined"
  | "close_requested"
  | "closed"
  | "kept"
  | "abandoned";

export class CleanupUnconfirmed extends Error {}

/** The marker locates the group. Only this browser session's creation records grant authority. */
export class Groups {
  private readonly conflicts = new Set<string>();
  private readonly identities = new Map<string, GroupIdentity>();
  private readonly bindings = new Map<string, Binding>();
  private readonly anchors = new Map<string, number>();
  private readonly members = new Map<string, Set<number>>();
  private readonly kept = new Set<string>();
  private readonly abandoned = new Set<string>();
  private readonly recovery = new Map<string, string>();
  private readonly closed = new Map<string, string>();
  private readonly orphaned = new Map<string, number>();
  private readonly recordedTabs = new Map<string, number>();
  private readonly pendingTabs = new Map<string, number>();
  private readonly creating = new Map<string, Promise<void>>();
  private saving: Promise<void> = Promise.resolve();

  constructor(
    private readonly limits: LifecycleSettings,
    private readonly groups: Map<string, number>,
    private readonly stop: (project: string, identity: string) => void,
    private readonly failed: () => void,
    private readonly browser = chrome,
    private readonly event: (identity: GroupIdentity, event: OwnershipEvent) => void = () => {},
  ) {}

  isControl(url: string | undefined): boolean {
    const chrome = this.browser;
    return url?.split("#", 1)[0] === chrome.runtime.getURL(PAGE);
  }

  isOwnerPage(url: string | undefined): boolean {
    return /^(chrome-extension|chrome|edge|devtools):\/\//.test(url ?? "");
  }

  isAnchor(tab: number): boolean {
    return (
      [...this.anchors.values()].includes(tab) ||
      [...this.bindings.values()].some((binding) => binding.anchor === tab)
    );
  }

  private marker(url: string | undefined): string | undefined {
    if (!this.isControl(url)) return;
    const id = url?.split("#")[1];
    return id && /^[a-f0-9]{32}$/.test(id) ? id : undefined;
  }

  private persist(): Promise<void> {
    const chrome = this.browser;
    // Serialize writes, but take the current snapshot when the write starts. A late older write
    // can never revive an identity that a completed cleanup removed.
    const write = this.saving.then(() =>
      chrome.storage.local.set({
        [STORAGE]: {
          schema: 1,
          groups: [...this.identities.values()],
          kept: [...this.kept],
          abandoned: [...this.abandoned],
          recovery: Object.fromEntries(this.recovery),
          recordedTabs: Object.fromEntries(this.recordedTabs),
        },
      }),
    );
    this.saving = write.catch(() => undefined);
    return write;
  }

  private persistMembers(): Promise<void> {
    const write = this.saving.then(() =>
      this.browser.storage.session.set({
        [MEMBERS]: Object.fromEntries([...this.members].map(([id, tabs]) => [id, [...tabs]])),
        [ANCHORS]: Object.fromEntries(this.anchors),
        [CLOSED]: Object.fromEntries(this.closed),
      }),
    );
    this.saving = write.catch(() => undefined);
    return write;
  }

  async load(): Promise<void> {
    const chrome = this.browser;
    const stored: unknown = (await chrome.storage.local.get(STORAGE))[STORAGE];
    if (stored !== undefined) {
      const registry =
        typeof stored === "object" && stored !== null
          ? (stored as Record<string, unknown>)
          : undefined;
      if (
        registry === undefined ||
        !("schema" in registry) ||
        registry.schema !== 1 ||
        !("groups" in registry) ||
        !Array.isArray(registry.groups) ||
        registry.groups.length > this.limits.groupsLimit
      ) {
        this.failed();
      } else {
        for (const value of registry.groups) {
          if (
            typeof value !== "object" ||
            value === null ||
            !("id" in value) ||
            typeof value.id !== "string" ||
            !/^[a-f0-9]{32}$/.test(value.id) ||
            this.identities.has(value.id) ||
            !("project" in value) ||
            !validProject(value.project) ||
            !("createdAtMs" in value) ||
            !Number.isSafeInteger(value.createdAtMs) ||
            Number(value.createdAtMs) < 0
          ) {
            this.failed();
            continue;
          }
          this.identities.set(value.id, {
            id: value.id,
            project: value.project,
            createdAtMs: Number(value.createdAtMs),
            ...("device" in value && validDevice(value.device) ? { device: value.device } : {}),
          });
        }
      }
      if (registry !== undefined) {
        if ("kept" in registry && Array.isArray(registry.kept)) {
          for (const id of registry.kept) {
            if (typeof id === "string" && this.identities.has(id)) this.kept.add(id);
          }
        }
        if ("abandoned" in registry && Array.isArray(registry.abandoned)) {
          for (const id of registry.abandoned) {
            if (typeof id === "string" && this.identities.has(id) && !this.kept.has(id))
              this.abandoned.add(id);
          }
        }
        if (
          "recovery" in registry &&
          typeof registry.recovery === "object" &&
          registry.recovery !== null
        ) {
          for (const [id, digest] of Object.entries(registry.recovery)) {
            if (
              this.identities.has(id) &&
              typeof digest === "string" &&
              /^[a-f0-9]{64}$/.test(digest)
            )
              this.recovery.set(id, digest);
          }
        }
        if (
          "recordedTabs" in registry &&
          typeof registry.recordedTabs === "object" &&
          registry.recordedTabs !== null
        ) {
          for (const [id, count] of Object.entries(registry.recordedTabs)) {
            if (
              this.identities.has(id) &&
              typeof count === "number" &&
              Number.isSafeInteger(count) &&
              count >= 0 &&
              count <= 256
            )
              this.recordedTabs.set(id, count);
          }
        }
      }
    }
    const proof = await chrome.storage.session.get([MEMBERS, ANCHORS, CLOSED]);
    const closed: unknown = proof[CLOSED];
    if (typeof closed === "object" && closed !== null) {
      for (const [digest, project] of Object.entries(closed).slice(-this.limits.groupsLimit)) {
        if (/^[a-f0-9]{64}$/.test(digest) && validProject(project))
          this.closed.set(digest, project);
      }
    }
    const membership: unknown = proof[MEMBERS];
    if (typeof membership === "object" && membership !== null) {
      for (const [id, tabs] of Object.entries(membership)) {
        if (
          this.identities.has(id) &&
          Array.isArray(tabs) &&
          tabs.length <= 256 &&
          tabs.every((tab) => Number.isSafeInteger(tab) && tab >= 0)
        )
          this.members.set(id, new Set(tabs as number[]));
      }
    }
    const anchors: unknown = proof[ANCHORS];
    if (typeof anchors === "object" && anchors !== null) {
      for (const [id, tab] of Object.entries(anchors)) {
        if (this.identities.has(id) && Number.isSafeInteger(tab) && tab >= 0)
          this.anchors.set(id, tab);
      }
    }
    await this.discover();
  }

  private async discover(): Promise<void> {
    const chrome = this.browser;
    const missing = [...this.identities.values()].filter(
      (identity) => !this.bindings.has(identity.id) && !this.creating.has(identity.project),
    );
    if (missing.length === 0) return;
    const tabs = await chrome.tabs.query({});
    for (const identity of missing) {
      const matches = tabs.filter((tab) => this.marker(tab.url ?? tab.pendingUrl) === identity.id);
      if (matches.length > 1) {
        this.conflicts.add(identity.id);
        continue;
      }
      const anchor = matches.length === 1 ? matches[0] : undefined;
      if (anchor?.id === undefined || anchor.groupId < 0) continue;
      const markers = tabs.filter(
        (tab) => tab.groupId === anchor.groupId && this.isControl(tab.pendingUrl ?? tab.url),
      );
      if (markers.length !== 1) {
        this.conflicts.add(identity.id);
        continue;
      }
      this.conflicts.delete(identity.id);
      this.bindings.set(identity.id, {
        identity,
        group: anchor.groupId,
        anchor: anchor.id,
        live: false,
      });
      this.orphaned.set(identity.id, Date.now());
      this.event(identity, this.provesAnchor(identity.id, anchor.id) ? "orphaned" : "quarantined");
    }
  }

  identity(id: string): GroupIdentity | undefined {
    return this.identities.get(id);
  }

  conflicted(id: string): boolean {
    return this.conflicts.has(id);
  }

  live(project: string): GroupIdentity | undefined {
    return [...this.bindings.values()].find(
      (binding) =>
        binding.live &&
        binding.identity.project === project &&
        !binding.finishing &&
        !this.abandoned.has(binding.identity.id),
    )?.identity;
  }

  owns(id: string | undefined, tab: number): boolean {
    return id !== undefined && !this.abandoned.has(id) && this.members.get(id)?.has(tab) === true;
  }

  private provesAnchor(id: string, tab: number | undefined): boolean {
    return tab !== undefined && this.members.has(id) && this.anchors.get(id) === tab;
  }

  async area(id: string): Promise<{ id: number; windowId: number } | undefined> {
    const binding = this.bindings.get(id);
    if (!binding?.live) return;
    const anchor = await this.browser.tabs.get(binding.anchor).catch(() => undefined);
    if (
      binding.live &&
      anchor?.groupId === binding.group &&
      this.marker(anchor.pendingUrl ?? anchor.url) === id
    )
      return { id: binding.group, windowId: anchor.windowId };
    return undefined;
  }

  async remember(id: string, tab: number): Promise<void> {
    const members = this.members.get(id);
    if (members?.has(tab)) return;
    const project = this.identities.get(id)?.project;
    if (
      !members ||
      members.size + (this.pendingTabs.get(id) ?? 0) >= this.limits.sessionTabLimit ||
      this.count(project) >= this.limits.projectTabLimit ||
      this.count() >= this.limits.totalTabLimit
    )
      throw new Error("group_capacity");
    members.add(tab);
    this.recordedTabs.set(id, members.size);
    try {
      await this.persistMembers();
      await this.persist();
      const identity = this.identities.get(id);
      if (identity) this.event(identity, "tab_created");
    } catch (error) {
      members.delete(tab);
      this.recordedTabs.set(id, members.size);
      throw error;
    }
  }

  reserveTab(id: string): () => void {
    const members = this.members.get(id);
    const project = this.identities.get(id)?.project;
    const pending = this.pendingTabs.get(id) ?? 0;
    if (
      !members ||
      members.size + pending >= this.limits.sessionTabLimit ||
      this.count(project) >= this.limits.projectTabLimit ||
      this.count() >= this.limits.totalTabLimit
    )
      throw new Error("group_capacity");
    this.pendingTabs.set(id, pending + 1);
    let reserved = true;
    return () => {
      if (!reserved) return;
      reserved = false;
      const remaining = this.pendingTabs.get(id) ?? 0;
      if (remaining <= 1) this.pendingTabs.delete(id);
      else this.pendingTabs.set(id, remaining - 1);
    };
  }

  private count(project?: string): number {
    let tabs = 0;
    for (const [id, identity] of this.identities) {
      if (project === undefined || identity.project === project)
        tabs +=
          (this.members.get(id)?.size ?? this.recordedTabs.get(id) ?? 0) +
          (this.pendingTabs.get(id) ?? 0);
    }
    return tabs;
  }

  pressured(): boolean {
    return this.count() >= this.limits.warningTabs;
  }

  async inventory(ownerReview = false): Promise<GroupInventory> {
    const [tabs, areas] = await Promise.all([
      this.browser.tabs.query({}),
      ownerReview ? this.browser.tabGroups.query({}) : [],
    ]);
    const marked = new Set(
      tabs
        .filter((tab) => {
          const id = this.marker(tab.pendingUrl ?? tab.url);
          return id !== undefined && this.identities.has(id);
        })
        .map((tab) => tab.groupId),
    );
    const legacy = new Map([...this.groups].map(([project, area]) => [area, project]));
    const unknown = areas
      .flatMap((area) => {
        const project = legacy.get(area.id) ?? (area.color === "cyan" ? area.title : undefined);
        if (marked.has(area.id) || !validProject(project)) return [];
        return [{ project, tabs: tabs.filter((tab) => tab.groupId === area.id).length }];
      })
      .slice(0, this.limits.groupsLimit);
    return {
      warning: this.pressured(),
      ...(unknown.length > 0 ? { owner_review: unknown } : {}),
      groups: [...this.identities].map(([id, identity]) => {
        const binding = this.bindings.get(id);
        const anchors = tabs.filter((tab) => this.marker(tab.pendingUrl ?? tab.url) === id);
        const anchor = anchors.length === 1 ? anchors[0] : undefined;
        const area = anchor && anchor.groupId >= 0 ? anchor.groupId : undefined;
        const siteTabs =
          area === undefined
            ? []
            : tabs.filter(
                (tab) => tab.groupId === area && !this.isOwnerPage(tab.pendingUrl ?? tab.url),
              );
        return {
          identity,
          state: this.kept.has(id)
            ? "kept"
            : this.abandoned.has(id)
              ? "abandoned"
              : anchors.length > 1 ||
                  this.conflicts.has(id) ||
                  !this.provesAnchor(id, anchor?.id) ||
                  area === undefined
                ? "quarantined"
                : binding?.live
                  ? "active"
                  : "orphaned",
          tabs: siteTabs.length,
          verifiedTabs: siteTabs.filter((tab) => tab.id !== undefined && this.owns(id, tab.id))
            .length,
        };
      }),
    };
  }

  private async recoveryBinding(project: string, digest: string): Promise<Binding | undefined> {
    await this.discover();
    const matches = [...this.bindings.values()].filter(
      (entry) =>
        entry.identity.project === project && this.recovery.get(entry.identity.id) === digest,
    );
    const entry = matches.length === 1 ? matches[0] : undefined;
    if (
      !entry ||
      this.kept.has(entry.identity.id) ||
      !this.provesAnchor(entry.identity.id, entry.anchor)
    )
      return undefined;
    return entry;
  }

  private async closeAbandoned(project: string, digest: string): Promise<boolean> {
    const abandoned = [...this.identities.values()].find(
      (identity) =>
        identity.project === project &&
        this.recovery.get(identity.id) === digest &&
        this.abandoned.has(identity.id),
    );
    if (!abandoned) return false;
    this.closed.set(digest, project);
    for (const oldest of this.closed.keys()) {
      if (this.closed.size <= this.limits.groupsLimit) break;
      this.closed.delete(oldest);
    }
    await this.persistMembers();
    return true;
  }

  async reclaim(project: string, digest: string): Promise<void> {
    if (this.closed.get(digest) === project) return;
    if (await this.closeAbandoned(project, digest)) return;
    const entry = await this.recoveryBinding(project, digest);
    if (this.closed.get(digest) === project) return;
    if (!entry || entry.live) throw new Error("group_ownership_conflict");
    await this.finish(entry, true).catch(() => {
      throw new CleanupUnconfirmed();
    });
  }

  async closeGeneration(project: string, digest: string): Promise<void> {
    if (this.closed.get(digest) === project) return;
    if (await this.closeAbandoned(project, digest)) return;
    const entry = await this.recoveryBinding(project, digest);
    if (this.closed.get(digest) === project) return;
    if (!entry) throw new CleanupUnconfirmed();
    await this.finish(entry, true);
  }

  orphan(id: string | undefined): void {
    if (!id) return;
    const binding = this.bindings.get(id);
    if (!binding?.live) return;
    binding.live = false;
    this.orphaned.set(id, Date.now());
    this.event(binding.identity, "orphaned");
  }

  private forget(tab: number): void {
    let changed = false;
    for (const [id, tabs] of this.members) {
      if (!tabs.delete(tab)) continue;
      changed = true;
      this.recordedTabs.set(id, tabs.size);
    }
    if (changed)
      void this.persistMembers()
        .then(() => this.persist())
        .catch(this.failed);
  }

  async ensure(project: string, recovery?: string, device?: string): Promise<void> {
    const current = this.creating.get(project);
    if (current) {
      await current;
      return this.ensure(project, recovery, device);
    }
    const work = this.create(project, recovery, device);
    this.creating.set(project, work);
    try {
      await work;
    } finally {
      if (this.creating.get(project) === work) this.creating.delete(project);
    }
  }

  private async create(project: string, recovery?: string, device?: string): Promise<void> {
    const chrome = this.browser;
    const live = this.live(project);
    if (live) {
      if (this.recovery.get(live.id) !== recovery) throw new Error("group_ownership_conflict");
      return;
    }
    if (
      [...this.identities.values()].some(
        (identity) =>
          identity.project === project &&
          this.conflicts.has(identity.id) &&
          !this.abandoned.has(identity.id),
      )
    )
      throw new Error("group_ownership_conflict");
    if (
      [...this.identities.values()].some(
        (identity) =>
          identity.project === project &&
          !this.kept.has(identity.id) &&
          !this.abandoned.has(identity.id),
      )
    )
      throw new Error("group_ownership_conflict");
    if (
      [...this.identities.values()].filter((identity) => !this.abandoned.has(identity.id)).length >=
      this.limits.groupsLimit
    )
      throw new Error("group_capacity");
    while (this.identities.size >= this.limits.groupsLimit) {
      const retired = [...this.identities.values()]
        .filter(
          (identity) =>
            this.abandoned.has(identity.id) && !this.bindings.get(identity.id)?.finishing,
        )
        .sort((a, b) => a.createdAtMs - b.createdAtMs)[0];
      if (!retired) throw new Error("group_capacity");
      this.retireAbandoned(retired.id);
    }
    const identity = {
      id: crypto.randomUUID().replaceAll("-", ""),
      project,
      createdAtMs: Date.now(),
      ...(validDevice(device) ? { device } : {}),
    };
    this.identities.set(identity.id, identity);
    if (recovery && /^[a-f0-9]{64}$/.test(recovery)) this.recovery.set(identity.id, recovery);
    // Persist before creating a browser resource, so a worker failure leaves recoverable authority.
    await this.persist();
    this.members.set(identity.id, new Set());
    await this.persistMembers();
    try {
      const tab = await chrome.tabs.create({
        url: `${chrome.runtime.getURL(PAGE)}#${identity.id}`,
        active: false,
      });
      if (tab.id === undefined) throw new Error("group_unavailable");
      // Chrome can still report about:blank until the requested control page commits. Its tab ID
      // is already reserved for the owner, including group events emitted before group() returns.
      this.anchors.set(identity.id, tab.id);
      await this.persistMembers();
      const group = await chrome.tabs.group({ tabIds: [tab.id] });
      const binding = { identity, group, anchor: tab.id, live: true };
      this.bindings.set(identity.id, binding);
      this.groups.set(project, group);
      await chrome.tabGroups.update(group, { title: project, color: "cyan", collapsed: false });
      this.event(identity, "group_created");
    } catch (error) {
      await this.abandon(identity.id);
      throw error;
    }
  }

  private retireAbandoned(id: string): void {
    this.identities.delete(id);
    this.bindings.delete(id);
    this.anchors.delete(id);
    this.members.delete(id);
    this.kept.delete(id);
    this.abandoned.delete(id);
    this.recovery.delete(id);
    this.orphaned.delete(id);
    this.recordedTabs.delete(id);
    this.pendingTabs.delete(id);
    this.conflicts.delete(id);
  }

  private async abandon(id: string): Promise<void> {
    if (this.kept.has(id)) return;
    this.conflicts.delete(id);
    if (this.abandoned.has(id)) return;
    this.abandoned.add(id);
    const binding = this.bindings.get(id);
    if (binding) binding.live = false;
    this.orphaned.delete(id);
    const identity = this.identities.get(id);
    if (identity) this.event(identity, "abandoned");
    await this.persist().catch(this.failed);
  }

  async closeId(id: string, closeTabs: boolean): Promise<void> {
    if (this.abandoned.has(id)) return;
    const binding = this.bindings.get(id);
    if (binding) await this.finish(binding, closeTabs);
  }

  async closeLife(id: string, closeTabs: boolean): Promise<void> {
    if (!this.kept.has(id)) await this.closeId(id, closeTabs);
  }

  private finish(binding: Binding, closeTabs: boolean): Promise<void> {
    if (binding.finishing) return binding.finishing;
    binding.live = false;
    this.event(binding.identity, "close_requested");
    binding.finishing = this.release(binding, closeTabs).finally(() => {
      delete binding.finishing;
    });
    return binding.finishing;
  }

  private async release(binding: Binding, closeTabs: boolean): Promise<void> {
    const chrome = this.browser;
    const identity = binding.identity.id;
    const all = await chrome.tabs.query({});
    const tabs = all.filter((tab) => tab.groupId === binding.group);
    const members = this.members.get(identity);
    // Multiple control tabs mean conflicting/duplicated ownership. Keep the area intact.
    const markers = tabs.filter((tab) => this.isControl(tab.pendingUrl ?? tab.url));
    if (
      !this.provesAnchor(identity, binding.anchor) ||
      all.filter((tab) => this.marker(tab.pendingUrl ?? tab.url) === identity).length !== 1 ||
      markers.length !== 1 ||
      markers[0]?.id !== binding.anchor ||
      this.marker(markers[0].pendingUrl ?? markers[0].url) !== identity
    ) {
      this.conflicts.add(identity);
      throw new Error("group_ownership_conflict");
    }
    this.conflicts.delete(identity);
    if (!closeTabs) {
      this.kept.add(identity);
      if (this.groups.get(binding.identity.project) === binding.group)
        this.groups.delete(binding.identity.project);
      await this.persist();
      await chrome.tabGroups.update(binding.group, { title: `${binding.identity.project} (kept)` });
      this.event(binding.identity, "kept");
      return;
    }
    // The marker proves which area was restored, not which site tabs the owner added.
    if (!members) throw new Error("group_ownership_conflict");
    for (const tab of tabs) {
      if (
        tab.id === undefined ||
        !members.has(tab.id) ||
        this.isOwnerPage(tab.url ?? tab.pendingUrl)
      )
        continue;
      const current = await chrome.tabs.get(tab.id).catch(() => undefined);
      if (
        current?.groupId !== binding.group ||
        !members.has(tab.id) ||
        this.isOwnerPage(current.pendingUrl ?? current.url)
      )
        continue;
      await chrome.tabs.remove(tab.id);
    }
    const remaining = await chrome.tabs.query({ groupId: binding.group });
    if (
      remaining.some(
        (tab) =>
          tab.id !== undefined &&
          members.has(tab.id) &&
          !this.isOwnerPage(tab.pendingUrl ?? tab.url),
      )
    )
      throw new CleanupUnconfirmed();
    const anchor = await chrome.tabs.get(binding.anchor).catch(() => undefined);
    if (
      anchor?.groupId === binding.group &&
      this.marker(anchor.pendingUrl ?? anchor.url) === binding.identity.id
    ) {
      // Closing the window's last grouped tab preserves Chrome's saved group. Dissolve the
      // group first, then recheck authority: the owner may move or navigate this control tab.
      const window = anchor.windowId;
      await chrome.tabs.ungroup(binding.anchor);
      const retired = await chrome.tabs.get(binding.anchor).catch(() => undefined);
      if (
        retired?.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE &&
        retired.windowId === window &&
        this.marker(retired.pendingUrl ?? retired.url) === binding.identity.id
      )
        await chrome.tabs.remove(binding.anchor);
    }
    this.bindings.delete(binding.identity.id);
    this.anchors.delete(binding.identity.id);
    this.identities.delete(binding.identity.id);
    this.kept.delete(identity);
    // Replayed acknowledgements identify the completed generation without acting on a new group.
    const digest = this.recovery.get(identity);
    if (digest !== undefined) {
      this.closed.set(digest, binding.identity.project);
      for (const oldest of this.closed.keys()) {
        if (this.closed.size <= this.limits.groupsLimit) break;
        this.closed.delete(oldest);
      }
    }
    this.recovery.delete(identity);
    this.orphaned.delete(identity);
    this.recordedTabs.delete(identity);
    this.members.delete(identity);
    if (this.groups.get(binding.identity.project) === binding.group)
      this.groups.delete(binding.identity.project);
    await this.persistMembers();
    await this.persist();
    this.event(binding.identity, "closed");
  }

  removed(tab: number): void {
    this.forget(tab);
    const binding = [...this.bindings.values()].find((entry) => entry.anchor === tab);
    if (!binding || binding.finishing) return;
    if (this.kept.has(binding.identity.id)) return;
    this.stop(binding.identity.project, binding.identity.id);
    void this.abandon(binding.identity.id);
  }

  moved(tab: number, group: number): void {
    for (const [id, members] of this.members) {
      if (members.has(tab) && this.bindings.get(id)?.group !== group) {
        this.forget(tab);
        break;
      }
    }
    const binding = [...this.bindings.values()].find((entry) => entry.anchor === tab);
    if (
      !binding ||
      binding.group === group ||
      binding.finishing ||
      this.kept.has(binding.identity.id)
    )
      return;
    this.stop(binding.identity.project, binding.identity.id);
    void this.abandon(binding.identity.id);
  }

  navigated(tab: number, url: string): void {
    if (this.isOwnerPage(url)) this.forget(tab);
    const binding = [...this.bindings.values()].find((entry) => entry.anchor === tab);
    if (
      !binding ||
      this.marker(url) === binding.identity.id ||
      binding.finishing ||
      this.kept.has(binding.identity.id)
    )
      return;
    this.stop(binding.identity.project, binding.identity.id);
    void this.abandon(binding.identity.id);
  }

  async recover(): Promise<void> {
    await this.discover();
    const attempts = await Promise.allSettled(
      [...this.bindings.values()]
        .filter((binding) => {
          const id = binding.identity.id;
          const since = this.orphaned.get(id);
          return (
            !binding.live &&
            this.provesAnchor(id, binding.anchor) &&
            !this.kept.has(id) &&
            !this.abandoned.has(id) &&
            since !== undefined &&
            Date.now() - since >= this.limits.orphanGraceMs
          );
        })
        .map((binding) => {
          if (!binding.finishing) this.event(binding.identity, "orphaned");
          return this.finish(binding, true);
        }),
    );
    // Chrome can restore a closed window later. A temporarily missing marker grants no browser
    // authority, but does not erase the bounded recovery record or make us forget its group.
    const failed = attempts.find((attempt) => attempt.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }
}
