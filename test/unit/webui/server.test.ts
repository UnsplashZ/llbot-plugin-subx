import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { FetchHandler, WebUIServer } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as plugin from '../../../src/index.js'
import { BiliAuth } from '../../../src/core/bilibili/auth.js'
import { BiliClient } from '../../../src/core/bilibili/client.js'
import { GroupConfigStore } from '../../../src/core/groupConfig.js'
import { SafeHttpClient } from '../../../src/core/http.js'
import { BiliVideoDownloader, type VideoDownloadResult } from '../../../src/core/media/index.js'
import { CardRenderer } from '../../../src/core/renderer/index.js'
import { SeenDirectory } from '../../../src/core/seenDirectory.js'
import { AtomicStore } from '../../../src/core/storage.js'
import { SubscriptionStore } from '../../../src/core/subscription/store.js'

let app: TestApp
let dispose: (() => Promise<void>) | undefined
const route = vi.fn<WebUIServer['route']>().mockReturnValue(() => {})
const history = { key: 'history', cursor: '1', card: { type: 'live' as const, id: '80', url: '', title: 'History' } }
const baseline = { events: [history], cursors: { live: '1' } }

beforeEach(async () => {
  route.mockClear()
  app = await createTestApp()
  vi.spyOn(BiliAuth.prototype, 'refresh').mockResolvedValue(undefined)
  vi.spyOn(BiliClient.prototype, 'getAccountInfo').mockResolvedValue({ loggedIn: false })
  vi.spyOn(BiliClient.prototype, 'resolve').mockImplementation(async link => ({
    type: link.type === 'user' ? 'user' : 'bangumi', id: link.id, url: link.url, title: `Source ${link.id}`,
  }))
  vi.spyOn(BiliClient.prototype, 'userFeed').mockResolvedValue(baseline)
  vi.spyOn(BiliClient.prototype, 'bangumiFeed').mockResolvedValue({ events: [], cursors: {} })
})

afterEach(async () => {
  await dispose?.()
  dispose = undefined
  await app.dispose()
  vi.restoreAllMocks()
})

async function load(config = {}, withWebui = true) {
  if (withWebui && !app.ctx.webuiServer) app.ctx.provide('webuiServer', { route })
  const resolved = plugin.Config(config as plugin.Config)
  const fiber = await app.ctx.plugin(plugin, resolved)
  dispose = () => fiber.dispose()
  if (withWebui) await vi.waitFor(() => expect(route).toHaveBeenCalledOnce())
  return resolved
}

async function request(method: string, path: string, body?: unknown) {
  const handler: FetchHandler = route.mock.calls[0][1]
  const response = await handler.fetch(new Request(`http://localhost:3080/api/subx${path}`, {
    method,
    ...(body !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  }))
  return { status: response.status, payload: await response.json() }
}

async function expectBadRequest(method: string, path: string, body?: unknown) {
  expect(await request(method, path, body)).toEqual({ status: 400, payload: { success: false, message: expect.any(String) } })
}

describe('/api/subx WebUI routes', () => {
  it('mounts a login-protected SDK route and aggregates overview sources', async () => {
    const first = app.bot({ platform: 'luckylillia', selfId: 'a', internal: {
      getGroupList: vi.fn().mockResolvedValue([{ group_id: 10, group_name: 'Ten' }, { group_id: '2', group_name: 'Two' }, null]),
    } })
    app.bot({ platform: 'luckylillia', selfId: 'b', internal: { getGroupList: vi.fn().mockRejectedValue(new Error('disconnected')) } })
    const offlineList = vi.fn()
    const offline = app.bot({ platform: 'luckylillia', selfId: 'offline', internal: { getGroupList: offlineList } })
    Object.defineProperty(offline, 'status', { value: 0 })
    const official = app.bot({ platform: 'qq' })
    const subscriptions = new SubscriptionStore(app.ctx.storage)
    await subscriptions.add({ botId: first.sid, channelId: '10' }, { kind: 'user', id: '80', label: 'UP' })
    await subscriptions.add({ botId: official.sid, channelId: '10' }, { kind: 'bangumi', id: '81', label: 'Season' })
    await subscriptions.add({ botId: offline.sid, channelId: '11' }, { kind: 'user', id: '80', label: 'UP' })
    await new GroupConfigStore(app.ctx.storage).replace('3', { cacheDuration: 1 })
    const downloads = join(await app.ctx.storage.dir(), 'downloads')
    await mkdir(downloads)
    await writeFile(join(downloads, 'overview.mp4'), 'test')
    vi.mocked(BiliClient.prototype.getAccountInfo).mockResolvedValueOnce({ loggedIn: true, uid: '80', name: 'Account' })
    await load({ enabledGroups: ['2', '3', '12', '21'], disabledGroups: ['21'], subscription: { enabled: false, checkIntervalSeconds: 90 } })

    expect(route).toHaveBeenCalledWith('/api/subx', { fetch: expect.any(Function) })
    expect(await request('GET', '/overview?unused=1')).toEqual({ status: 200, payload: { success: true, data: {
      account: { loggedIn: true, uid: '80', name: 'Account' }, downloads: { fileCount: 1, totalBytes: 4, activeTasks: 0 },
      polling: { enabled: false, checkIntervalSeconds: 90 }, bots: Array.from(app.ctx.bots, ({ sid, platform, selfId }) => ({ sid, platform, selfId, name: 'Bot' })),
      groups: [
        { id: '2', name: 'Two', botId: first.sid, source: 'live', enabled: true, hasOverride: false, subscriptionCount: 0 },
        { id: '3', source: 'config', enabled: true, hasOverride: true, subscriptionCount: 0 },
        { id: '10', name: 'Ten', botId: first.sid, source: 'live', enabled: false, hasOverride: false, subscriptionCount: 1 },
        { id: '10', botId: official.sid, source: 'config', enabled: false, hasOverride: false, subscriptionCount: 1 },
        { id: '11', botId: offline.sid, source: 'config', enabled: false, hasOverride: false, subscriptionCount: 1 },
        { id: '12', source: 'config', enabled: true, hasOverride: false, subscriptionCount: 0 },
        { id: '21', source: 'config', enabled: false, hasOverride: false, subscriptionCount: 0 },
      ],
    } } })
    expect(offlineList).not.toHaveBeenCalled()
    vi.mocked(BiliClient.prototype.getAccountInfo).mockRejectedValueOnce(new Error('account unavailable'))
    await writeFile(join(await app.ctx.storage.dir(), 'subscriptions.json'), '{')
    expect((await request('GET', '/overview')).payload).toMatchObject({ success: true, data: {
      account: { loggedIn: false, error: true }, groups: expect.arrayContaining([{ id: '10', name: 'Ten', botId: first.sid, source: 'live',
        enabled: false, hasOverride: false, subscriptionCount: 0 }]),
    } })
  })

  it('paginates Satori directories, merges observations, and falls back to OneBot on ntqq', async () => {
    const groupId = '9297DBB242186F1A31D8EC990BAAC9EF'
    const unusedFallback = vi.fn()
    const official = app.bot({ platform: 'qq', internal: { getGroupList: unusedFallback, getGroupMemberList: unusedFallback } })
    const standardGroups = vi.fn().mockResolvedValueOnce({ data: [{ id: groupId, name: 'Live group' }], next: 'groups-2' })
      .mockResolvedValueOnce({ data: [{ id: '2', name: 'Two', avatar: 'https://example.com/group.png' }] })
    const standardMembers = vi.fn().mockResolvedValueOnce({ data: [{ user: { id: '80', name: 'Account', avatar: 'https://example.com/user.png' } }], next: 'members-2' })
      .mockResolvedValueOnce({ data: [{ id: '81', nick: 'Guest' }, { user: { id: '80' } }] })
    Object.defineProperties(official, { getGuildList: { value: standardGroups }, getGuildMemberList: { value: standardMembers } })
    const oneBotGroups = vi.fn().mockResolvedValue([{ group_id: 20, group_name: 'QQ Group', avatar_url: 'https://example.com/qq.png' }])
    const oneBotMembers = vi.fn().mockResolvedValue([{ user_id: 82, card: 'Group card', nickname: 'User', role: 'admin' }])
    const ntqq = app.bot({ platform: 'ntqq', internal: { getGroupList: oneBotGroups, getGroupMemberList: oneBotMembers } })
    Object.defineProperties(ntqq, {
      getGuildList: { value: vi.fn().mockResolvedValue({ data: [] }) },
      getGuildMemberList: { value: vi.fn().mockRejectedValue(new Error('unsupported')) },
    })
    const seenOnly = app.bot({ platform: 'qq', selfId: 'seen-only' })
    const offline = app.bot({ platform: 'ntqq', selfId: 'offline' })
    Object.defineProperty(offline, 'status', { value: 0 })
    const lucky = app.bot({ platform: 'luckylillia' })
    await load()
    await official.receive('hello', { guildId: groupId, userId: '80', event: { member: { nick: 'Seen card' } } })
    await official.receive('hello', { guildId: groupId, userId: '83', name: 'Seen member' })
    await official.receive('hello', { guildId: '3', event: { guild: { id: '3', name: 'Seen group' } } })
    await seenOnly.receive('hello', { guildId: groupId, userId: groupId, name: 'Official member' })
    const store = new SubscriptionStore(app.ctx.storage)
    await store.add({ botId: official.sid, channelId: '4' }, { kind: 'user', id: '80', label: 'UP' })

    const bots = (await request('GET', '/bots')).payload.data.bots
    expect(bots.map(({ sid }: { sid: string }) => sid)).toEqual([ntqq.sid, lucky.sid, official.sid, seenOnly.sid, offline.sid])
    expect(bots).toEqual(expect.arrayContaining([{ sid: ntqq.sid, selfId: ntqq.selfId, platform: 'ntqq', name: 'Bot', status: 1, online: true }]))
    const botPath = `/bots/${encodeURIComponent(official.sid)}/groups`
    expect((await request('GET', botPath)).payload.data).toMatchObject({ botId: official.sid, status: 'ok', groups: [
      { id: '2', avatar: 'https://example.com/group.png', source: 'live' }, { id: '3', name: 'Seen group', source: 'seen' },
      { id: '4', subscriptionCount: 1, source: 'config' }, { id: groupId, name: 'Live group', source: 'live' },
    ] })
    expect(standardGroups.mock.calls).toEqual([[undefined], ['groups-2']])
    expect((await request('GET', `${botPath}/${groupId}/members`)).payload.data).toMatchObject({ botId: official.sid, groupId, status: 'ok', members: expect.arrayContaining([
      { id: '80', name: 'Account', nick: 'Seen card', avatar: 'https://example.com/user.png', source: 'live' },
      { id: '81', nick: 'Guest', source: 'live' }, { id: '83', name: 'Seen member', source: 'seen' },
    ]) })
    expect(standardMembers.mock.calls).toEqual([[groupId, undefined], [groupId, 'members-2']])
    expect(unusedFallback).not.toHaveBeenCalled()

    const ntqqPath = `/bots/${ntqq.sid}/groups`
    expect((await request('GET', ntqqPath)).payload.data).toMatchObject({ status: 'ok', groups: [
      { id: '20', name: 'QQ Group', avatar: 'https://example.com/qq.png', source: 'live' },
    ] })
    expect((await request('GET', `${ntqqPath}/20/members`)).payload.data).toMatchObject({ status: 'ok', members: [
      { id: '82', nick: 'Group card', name: 'User', role: 'admin', source: 'live' },
    ] })
    expect(oneBotMembers).toHaveBeenCalledExactlyOnceWith({ group_id: '20' })
    expect((await request('GET', `/bots/${seenOnly.sid}/groups/${groupId}/members`)).payload.data).toMatchObject({
      status: 'partial', message: expect.any(String), members: [{ id: groupId, name: 'Official member', source: 'seen' }],
    })
  })

  it('restores observed QQ groups and members after the plugin reloads', async () => {
    const official = app.bot({ platform: 'qq' })
    const other = app.bot({ platform: 'qq', selfId: 'other' })
    const groupId = '9297DBB242186F1A31D8EC990BAAC9EF'
    const addedId = 'EC1A305B2B514969859022498DCA7A53'
    const path = `/bots/${encodeURIComponent(official.sid)}/groups`
    const emptyDirectory = {
      status: 'unavailable', groups: [],
      message: 'QQ 官方平台不提供普通群枚举接口；在群内 @机器人 互动一次后会自动记录并显示在此处，也可手动输入群 OpenID。',
    }
    Object.defineProperty(official, 'getGuildList', { value: vi.fn().mockResolvedValue({ data: [] }) })
    await load()
    expect((await request('GET', path)).payload.data).toMatchObject(emptyDirectory)

    await official.receive('hello', { guildId: groupId, userId: '80', name: 'Account', event: {
      channel: { id: groupId, name: 'Observed group' }, member: { nick: 'Group card' },
    } })
    await official.receive('direct message', { channelId: 'private:81', userId: '81' })
    await official.emit('guild-added', { guild: { id: addedId, name: 'Added group' } })
    await dispose?.()
    dispose = undefined
    route.mockClear()
    await load()

    expect((await request('GET', path)).payload.data).toMatchObject({ status: 'partial', groups: [
      { id: groupId, name: 'Observed group', source: 'seen' }, { id: addedId, name: 'Added group', source: 'seen' },
    ] })
    expect((await request('GET', `${path}/${groupId}/members`)).payload.data).toMatchObject({ status: 'partial', members: [
      { id: '80', nick: 'Group card', name: 'Account', source: 'seen' },
    ] })
    expect((await request('GET', `/bots/${encodeURIComponent(other.sid)}/groups`)).payload.data).toMatchObject(emptyDirectory)
  })

  it('bounds persisted directories per bot and group and skips writes for unchanged names', async () => {
    const botId = 'qq:test', otherBotId = 'qq:other', groupId = 'group-200', memberId = 'member-100'
    const directory = new SeenDirectory(app.ctx.storage)
    await Promise.all([
      ...Array.from({ length: 201 }, (_, index) => directory.recordGroup(botId, `group-${index}`, `Group ${index}`)),
      ...Array.from({ length: 101 }, (_, index) => directory.recordMember(botId, groupId, `member-${index}`, `Member ${index}`)),
      directory.recordGroup(otherBotId, 'group-0'),
    ])
    await directory.settled()

    const restored = new SeenDirectory(app.ctx.storage)
    const groups = await restored.getGroups(botId)
    const members = await restored.getMembers(botId, groupId)
    expect(groups).toHaveLength(200)
    expect(groups[0].id).toBe('group-1')
    expect(members).toHaveLength(100)
    expect(members[0].id).toBe('member-1')
    expect(await restored.getGroups(otherBotId)).toEqual([{ id: 'group-0' }])

    const write = vi.spyOn(AtomicStore.prototype, 'update')
    await restored.recordGroup(botId, groupId, 'Group 200')
    await restored.recordMember(botId, groupId, memberId, 'Member 100')
    await restored.recordMember(botId, groupId, memberId)
    await restored.settled()
    expect(write).not.toHaveBeenCalled()

    await restored.recordMember(botId, groupId, memberId, 'Renamed member')
    expect(write).toHaveBeenCalledOnce()
    expect((await new SeenDirectory(app.ctx.storage).getMembers(botId, groupId)).at(-1)).toMatchObject({ id: memberId, name: 'Renamed member' })
  })

  it('lists, replaces and removes group overrides and restores inheritance', async () => {
    const config = await load({ cacheDuration: 42, rendering: { showId: true }, bilibili: { cookie: 'example-cookie', refreshToken: 'example-token' },
      platforms: { xiaohongshuCookie: 'example-platform-cookie' } })
    const groupId = '12345678901234567890', path = `/groups/${groupId}`
    expect((await request('GET', '/account')).payload.data).toEqual({ loggedIn: false, source: 'config' })
    expect((await request('GET', '/groups')).payload).toEqual({ success: true, data: { revision: 0, groups: {} } })
    expect((await request('PUT', path, { cacheDuration: 0, rendering: { showId: false }, blacklistedUsers: ['80'] })).payload)
      .toMatchObject({ success: true, data: { groupId, effective: { cacheDuration: 0, rendering: { showId: false }, blacklistedUsers: ['80'] } } })

    const override = { download: { resolution: '720p' }, rendering: { labelConfig: { video: false } } }
    const replaced = await request('PUT', path, override)
    expect(replaced).toMatchObject({ status: 200, payload: { success: true, data: {
      groupId, override, effective: { cacheDuration: 42, blacklistedUsers: [], rendering: { showId: true, labelConfig: { video: false } },
        download: { resolution: '720p' }, platforms: { bilibili: true } },
    } } })
    expect(Object.keys(replaced.payload.data.effective)).toEqual(['cacheDuration', 'platforms', 'blacklistedUsers', 'rendering', 'download'])
    expect(Object.keys(replaced.payload.data.effective.platforms)).toEqual(['bilibili', 'douyin', 'xiaohongshu'])
    expect((await request('GET', '/groups')).payload).toEqual({ success: true, data: { revision: 2, groups: { [groupId]: override } } })
    expect((await request('PUT', path, {})).payload).toMatchObject({ success: true, data: { groupId, override: null, effective: { cacheDuration: 42 } } })
    expect((await request('GET', '/groups')).payload).toEqual({ success: true, data: { revision: 3, groups: {} } })
    await request('PUT', path, override)
    expect((await request('DELETE', path)).payload).toEqual({ success: true, data: { groupId, cleared: true, revision: 5, groups: {} } })
    expect((await request('DELETE', path)).payload).toEqual({ success: true, data: { groupId, cleared: false, revision: 6, groups: {} } })
    expect((await new GroupConfigStore(app.ctx.storage).effective(config, groupId)).download.resolution).toBe('1080p')
  })

  it('rejects invalid group IDs, malformed JSON and unsupported overrides', async () => {
    await load()
    for (const id of ['', '%20abc', 'abc%00', 'abc%C2%85', 'abc%FF', 'a'.repeat(129)]) {
      await expectBadRequest('PUT', `/groups/${id}`, {})
      await expectBadRequest('DELETE', `/groups/${id}`)
    }
    for (const body of [null, [], { cacheDuration: -1 }, { cacheDuration: 86401 }, { platforms: { bilibili: false } },
      { rendering: { nightStart: '24:00' } }, { rendering: { labelConfig: { video: 1 } } },
      { download: { resolution: '4k' } }, { blacklistedUsers: [80] }, { extra: true }]) {
      await expectBadRequest('PUT', '/groups/20', body)
    }
    const invalidJson = new Request('http://localhost/api/subx/groups/20', { method: 'PUT', body: '{' })
    const response = await route.mock.calls[0][1].fetch(invalidJson)
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ success: false, message: expect.any(String) })
    expect((await request('GET', '/groups')).payload).toEqual({ success: true, data: { revision: 0, groups: {} } })
  })

  it('serializes competing writes to a legacy group file and returns the current revision on conflicts', async () => {
    const groupId = '9297DBB242186F1A31D8EC990BAAC9EF', path = `/groups/%39${groupId.slice(1)}`
    const legacy = { '20': { cacheDuration: 3 } }
    await writeFile(join(await app.ctx.storage.dir(), 'group-config.json'), JSON.stringify({ version: 1, groups: legacy }))
    await load()
    expect((await request('GET', '/groups')).payload.data).toEqual({ revision: 0, groups: legacy })
    const blacklistedUsers = ['80', groupId]
    const attempts = await Promise.all([
      request('PUT', path, { override: { blacklistedUsers }, revision: 0 }),
      request('PUT', path, { override: { cacheDuration: 50 }, revision: 0 }),
    ])
    const winner = attempts.find(result => result.status === 200)!
    expect(winner.payload.data).toMatchObject({ groupId, revision: 1 })
    const snapshot = { revision: 1, groups: { ...legacy, [groupId]: winner.payload.data.override } }
    expect(attempts.find(result => result.status === 409)?.payload).toEqual({ success: false, message: expect.any(String), data: snapshot })
    await expectBadRequest('PUT', path, { override: {}, revision: '1' })
    await expectBadRequest('DELETE', `${path}?revision=1e0`)
    const groupStore = new GroupConfigStore(app.ctx.storage)
    await groupStore.update(groupId, group => { group.blacklistedUsers = blacklistedUsers })
    expect(await request('DELETE', `${path}?revision=1`)).toEqual({ status: 409, payload: {
      success: false, message: expect.any(String), data: { revision: 2, groups: { ...legacy, [groupId]: { ...winner.payload.data.override, blacklistedUsers } } },
    } })
    expect((await request('DELETE', `${path}?revision=2`)).payload.data).toEqual({ groupId, cleared: true, revision: 3, groups: legacy })
  })

  it('creates subscription baselines, filters flattened items and removes subscriptions', async () => {
    const bot = app.bot(), offline = app.bot({ selfId: 'offline' })
    Object.defineProperty(offline, 'status', { value: 0 })
    await load({ enabledGroups: ['20', '9297DBB242186F1A31D8EC990BAAC9EF'] })
    const user = { channelId: '20', kind: 'user', target: '80' }
    expect(await request('POST', '/subscriptions', user)).toEqual({ status: 200, payload: { success: true, data: { added: true, id: '80', label: 'Source 80', pausedReason: null } } })
    expect((await request('POST', '/subscriptions', user)).payload.data.added).toBe(false)
    const store = new SubscriptionStore(app.ctx.storage)
    const [record] = await store.list({ botId: bot.sid, channelId: '20' })
    expect(record).toMatchObject({ initialized: true, cursors: { live: '1' }, delivered: ['history'], pending: [] })
    expect(BiliClient.prototype.userFeed).toHaveBeenCalledWith('80', {})
    await store.stage(record, { events: [{ ...history, key: 'new', cursor: '2' }], cursors: { live: '2' } })
    await store.delivered(record, { ...history, key: 'new-video', videoBvid: 'BV1xx411c7mD' }, true)

    expect((await request('POST', '/subscriptions', { botId: offline.sid, channelId: '20', kind: 'bangumi', target: 'ss81' })).payload)
      .toEqual({ success: true, data: { added: true, id: '81', label: 'Source 81', pausedReason: '机器人离线' } })
    expect(BiliClient.prototype.bangumiFeed).toHaveBeenCalledWith('81', {})
    const openId = '9297DBB242186F1A31D8EC990BAAC9EF'
    expect((await request('POST', '/subscriptions', { ...user, channelId: openId })).status).toBe(200)
    const userItem = { botId: bot.sid, channelId: '20', kind: 'user', id: '80', label: 'Source 80', pendingCount: 1, pendingVideoCount: 1, pausedReason: null }
    const seasonItem = { botId: offline.sid, channelId: '20', kind: 'bangumi', id: '81', label: 'Source 81', pendingCount: 0, pendingVideoCount: 0, pausedReason: '机器人离线' }
    const otherItem = { ...userItem, channelId: openId, pendingCount: 0, pendingVideoCount: 0 }
    expect((await request('GET', '/subscriptions')).payload).toEqual({ success: true, data: { items: [userItem, seasonItem, otherItem] } })
    expect((await request('GET', `/subscriptions?botId=${encodeURIComponent(bot.sid)}`)).payload.data.items).toEqual([userItem, otherItem])
    expect((await request('GET', '/subscriptions?channelId=20')).payload.data.items).toEqual([userItem, seasonItem])
    expect((await request('GET', `/subscriptions?botId=${encodeURIComponent(bot.sid)}&channelId=20`)).payload.data.items).toEqual([userItem])
    const removal = { botId: bot.sid, channelId: '20', kind: 'user', id: '80' }
    expect((await request('DELETE', '/subscriptions', removal)).payload).toEqual({ success: true, data: { removed: true } })
    expect((await request('DELETE', '/subscriptions', removal)).payload).toEqual({ success: true, data: { removed: false } })
    expect((await request('GET', '/subscriptions?channelId=20')).payload.data.items).toEqual([seasonItem])
  })

  it('rejects invalid subscription requests, including ambiguous and unavailable automatic bot selection', async () => {
    await load()
    const user = { channelId: '20', kind: 'user', target: '80' }
    await expectBadRequest('POST', '/subscriptions', user)
    const bot = app.bot()
    app.bot({ selfId: 'other' })
    await expectBadRequest('POST', '/subscriptions', user)
    for (const fields of [{ botId: null }, { botId: '' }, { botId: 'ntqq:unregistered' }, { kind: 'live' }, { channelId: '' },
      { channelId: 'x\ty' }, { target: '  ' }, { target: 'invalid' }]) {
      await expectBadRequest('POST', '/subscriptions', { botId: bot.sid, ...user, ...fields })
    }
    for (const fields of [{ botId: undefined }, { channelId: ' ' }, { id: 'ss81' }, { kind: 'live' }]) {
      await expectBadRequest('DELETE', '/subscriptions', { botId: bot.sid, channelId: '20', kind: 'user', id: '80', ...fields })
    }
    await expectBadRequest('GET', '/subscriptions?botId=')
    await expectBadRequest('GET', '/subscriptions?channelId=%20')
    expect((await request('GET', '/subscriptions')).payload.data.items).toEqual([])
    expect(BiliClient.prototype.userFeed).not.toHaveBeenCalled()
  })

  it('delivers a historical luckylillia subscription through the online ntqq alias', async () => {
    vi.useFakeTimers()
    try {
      const bot = app.bot({ platform: 'ntqq', selfId: '80' })
      const target = { botId: 'luckylillia:80', channelId: '20' }
      await new SubscriptionStore(app.ctx.storage).add(target, { kind: 'user', id: '80', label: 'UP' }, baseline)
      vi.spyOn(CardRenderer.prototype, 'render').mockResolvedValue(Buffer.from('preview'))
      vi.mocked(BiliClient.prototype.userFeed).mockResolvedValue({ events: [{ ...history, key: 'live:2', cursor: '2' }], cursors: { live: '2' } })
      await load({ subscription: { checkIntervalSeconds: 30 }, enabledGroups: ['20'], disabledGroups: ['21'] })
      expect((await request('GET', '/subscriptions')).payload.data.items).toMatchObject([{ ...target, pausedReason: null }])
      await expectBadRequest('POST', '/subscriptions', { ...target, kind: 'user', target: '80' })
      expect((await request('POST', '/subscriptions', { botId: bot.sid, channelId: '21', kind: 'user', target: '80' })).payload.data.pausedReason)
        .toBe('该群已禁用 SubX')
      await vi.advanceTimersByTimeAsync(30_000)
      await vi.waitFor(() => expect(bot.sent).toHaveLength(1))
      expect(bot.sent[0].channelId).toBe(target.channelId)
    } finally { vi.useRealTimers() }
  })

  it('renders a PNG QR code, maps scan states and invalidates cached cards after login', async () => {
    const url = 'https://passport.bilibili.com/login', key = 'qr+key'
    const pollStates = [86101, 86090, 0, 86038]
    const transport = vi.spyOn(SafeHttpClient.prototype, 'request').mockImplementation(async address => {
      const endpoint = new URL(address)
      if (!endpoint.pathname.endsWith('/qrcode/generate') && !endpoint.pathname.endsWith('/qrcode/poll')) throw new Error('Unexpected HTTP call')
      const headers = new Headers()
      const data = endpoint.pathname.endsWith('/generate') ? { url, qrcode_key: key } : { code: pollStates.shift() }
      if ('code' in data && data.code === 0) {
        headers.append('Set-Cookie', 'SESSDATA=qr-session')
        headers.append('Set-Cookie', 'bili_jct=qr-csrf')
      }
      return { url: address, status: 200, headers, body: Buffer.from(JSON.stringify({ code: 0, data })) }
    })
    const bot = app.bot()
    await load()
    const user = { botId: bot.sid, channelId: '20', kind: 'user', target: '80' }
    await request('POST', '/subscriptions', user)
    expect(BiliClient.prototype.resolve).toHaveBeenCalledOnce()

    const qr = await request('POST', '/bilibili/qr')
    expect(qr).toEqual({ status: 200, payload: { success: true, data: { key, url, qrDataUrl: expect.stringMatching(/^data:image\/png;base64,/) } } })
    const png = Buffer.from(qr.payload.data.qrDataUrl.split(',')[1], 'base64')
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    await expectBadRequest('GET', '/bilibili/qr/poll')
    await expectBadRequest('GET', '/bilibili/qr/poll?key=')
    await expectBadRequest('POST', '/bilibili/qr/poll', { key: 42 })
    expect((await request('GET', '/account')).payload.data).toEqual({ loggedIn: false, source: 'none' })
    for (const status of ['pending', 'scanned', 'success', 'expired']) {
      const result = status === 'success' ? await request('POST', '/bilibili/qr/poll', { key })
        : await request('GET', `/bilibili/qr/poll?key=${encodeURIComponent(key)}`)
      expect(result.payload).toEqual({ success: true, data: { status } })
      if (status === 'scanned') {
        await request('POST', '/subscriptions', user)
        expect(BiliClient.prototype.resolve).toHaveBeenCalledOnce()
      }
    }
    const credentials = JSON.parse(await readFile(join(await app.ctx.storage.dir(), 'bilibili-credentials.json'), 'utf8'))
    expect(credentials.cookie).toBe('SESSDATA=qr-session; bili_jct=qr-csrf')
    vi.mocked(BiliClient.prototype.getAccountInfo).mockResolvedValueOnce({ loggedIn: true, uid: '80', name: 'Account' })
    expect((await request('GET', '/account')).payload.data).toEqual({ loggedIn: true, uid: '80', name: 'Account', source: 'qr' })
    expect(transport.mock.calls.slice(1).map(([address]) => new URL(address).searchParams.get('qrcode_key'))).toEqual([key, key, key, key])
    await request('POST', '/subscriptions', user)
    expect(BiliClient.prototype.resolve).toHaveBeenCalledTimes(2)
  })

  it('protects files during a media task and reports actual cleanup counts after it finishes', async () => {
    const filePath = join(await app.ctx.storage.dir(), 'downloads', 'video.mp4')
    await mkdir(dirname(filePath))
    await writeFile(filePath, 'video')
    let finishDownload!: (result: VideoDownloadResult) => void
    const inFlight = new Promise<VideoDownloadResult>(resolve => { finishDownload = resolve })
    const scheduleDelete = vi.fn()
    vi.spyOn(BiliVideoDownloader.prototype, 'downloadRecent').mockReturnValue(inFlight)
    vi.spyOn(CardRenderer.prototype, 'render').mockResolvedValue(Buffer.from('preview'))
    vi.mocked(BiliClient.prototype.resolve).mockImplementation(async link => ({
      type: 'video', id: link.id, url: link.url, title: 'Video', pages: [{ page: 1, cid: 1, part: 'Part' }],
    }))
    await load({ download: { enabled: true }, enabledGroups: ['20'] })
    const bot = app.bot()
    try {
      await bot.receive('https://www.bilibili.com/video/BV1xx411c7mD', { guildId: '20' })
      expect(BiliVideoDownloader.prototype.downloadRecent).toHaveBeenCalledOnce()
      expect((await request('GET', '/downloads')).payload.data).toEqual({ fileCount: 1, totalBytes: 5, activeTasks: 1 })
      expect(await request('POST', '/downloads/clean')).toEqual({ status: 200, payload: { success: true, data: {
        cleaned: false, deletedFiles: 0, freedBytes: 0, reason: 'busy',
      } } })
      expect(await readFile(filePath, 'utf8')).toBe('video')
    } finally {
      finishDownload({ filePath, scheduleDelete, sizeBytes: 5, durationSeconds: 1, bvid: 'BV1xx411c7mD', pageIndex: 0, resolution: '720p' })
    }
    await vi.waitFor(() => expect(scheduleDelete).toHaveBeenCalledOnce())
    expect(await request('POST', '/downloads/clean')).toEqual({ status: 200, payload: { success: true, data: { cleaned: true, deletedFiles: 1, freedBytes: 5 } } })
    await expect(readFile(filePath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('loads and serves chat commands when the SDK has no webuiServer', async () => {
    await load({ enabledGroups: ['20'] }, false)
    expect(route).not.toHaveBeenCalled()
    expect((await app.bot().receive('/subx状态', { guildId: '20' })).join('')).toContain('SubX 状态')
  })

  it('returns the failure envelope for unknown routes and dependency errors', async () => {
    await load()
    expect(await request('GET', '/missing')).toEqual({ status: 404, payload: { success: false, message: expect.any(String) } })
    vi.spyOn(BiliAuth.prototype, 'generateQr').mockRejectedValue(new Error('internal detail'))
    const result = await request('POST', '/bilibili/qr')
    expect(result).toEqual({ status: 500, payload: { success: false, message: expect.any(String) } })
    expect(result.payload.message).not.toContain('internal detail')
  })
})
