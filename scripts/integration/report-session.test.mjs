import assert from 'node:assert/strict'
import test from 'node:test'
import { QueryClient } from '@tanstack/react-query'
import { createJiti } from 'jiti'

const { observeReportSession } = await createJiti(import.meta.url).import('../../lib/report-session.ts')

const accountA = { user: { id: 'report-admin-a' }, access_token: 'fixture-token-a' }
const accountB = { user: { id: 'report-admin-b' }, access_token: 'fixture-token-b' }

function reportSessionFixture(read = async session => session) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
    let currentAuth = accountA
    let active
    const observer = observeReportSession(
        () => read(currentAuth),
        session => { active = session },
        queryKey => queryClient.removeQueries({ queryKey })
    )
    observer.update('INITIAL_SESSION', currentAuth)

    return {
        observer, queryClient,
        get session() { return active },
        setAuth(session) { currentAuth = session },
        setSession(event, session) {
            currentAuth = session
            observer.update(event, session)
        },
        readTotals(from = active) {
            return queryClient.fetchQuery({
                queryKey: [...from.queryKey, 'overview', '2026-12-01'],
                queryFn: () => from.readToken()
            })
        }
    }
}

test('same filter uses only the current account cache, and sign-out removes that session data', async () => {
    const reports = reportSessionFixture()
    const sessionA = reports.session
    assert.equal(await reports.readTotals(), accountA.access_token)

    reports.setSession('SIGNED_IN', accountB)
    const sessionB = reports.session
    assert.equal(reports.queryClient.getQueriesData({ queryKey: sessionA.queryKey }).length, 0)
    await assert.rejects(sessionA.readToken(), /เซสชัน/)
    assert.equal(await reports.readTotals(), accountB.access_token)

    reports.setSession('SIGNED_OUT', null)
    assert.equal(reports.session, null)
    assert.equal(reports.queryClient.getQueriesData({ queryKey: sessionB.queryKey }).length, 0)
    await assert.rejects(sessionB.readToken(), /เซสชัน/)

    reports.setSession('SIGNED_IN', { ...accountB, access_token: 'fixture-token-b-new-session' })
    assert.notDeepEqual(reports.session.queryKey, sessionB.queryKey)
    assert.equal(await reports.readTotals(), 'fixture-token-b-new-session')
})

test('a request checks live credentials even before the account change event is delivered', async () => {
    const reports = reportSessionFixture()
    const sessionA = reports.session
    assert.equal(await sessionA.readToken(), accountA.access_token)
    reports.setAuth(accountB)
    await assert.rejects(sessionA.readToken(), /เซสชัน/)
})

test('a pending credential read is shared only while its session is active', async () => {
    let resolveSession
    let reads = 0
    const reports = reportSessionFixture(session => {
        reads++
        return session === accountA ? new Promise(resolve => { resolveSession = resolve }) : Promise.resolve(session)
    })
    const sessionA = reports.session
    const first = sessionA.readToken()
    const second = sessionA.readToken()
    assert.equal(reads, 1)

    reports.setSession('SIGNED_OUT', null)
    assert.equal(sessionA.signal.aborted, true)
    reports.setSession('SIGNED_IN', accountB)
    assert.equal(await reports.session.readToken(), accountB.access_token)
    resolveSession(accountA)
    await Promise.all([assert.rejects(first, /เซสชัน/), assert.rejects(second, /เซสชัน/)])
})

test('a refresh reads the rotated credential and retains the current account cache', async () => {
    const reports = reportSessionFixture()
    const session = reports.session
    assert.equal(await session.readToken(), accountA.access_token)

    const refreshed = { ...accountA, access_token: 'fixture-token-a-refreshed' }
    reports.setSession('TOKEN_REFRESHED', refreshed)
    assert.equal(reports.session, session)
    assert.equal(await session.readToken(), refreshed.access_token)
})
