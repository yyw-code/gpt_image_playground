import { useEffect, useRef, useState } from 'react'
import type { ApiProfile } from '../types'
import { fetchSiteKeys, getSiteKeyAccessError, getSiteKeyUnavailableReason, readSiteSessionToken } from '../lib/siteKeys'
import { hasOfficialImageGroup } from '../lib/siteProfiles'

/** 核对手填或旧配置的密钥。只向同源主站分页读取本人列表，匹配后通知调用方，不向主站传入待查 Key。 */
export function useSiteImageKeyLookup(profile: ApiProfile | null, onMatch: (apiKey: string, tag?: string) => void) {
  const latest = useRef({ profile, onMatch })
  latest.current = { profile, onMatch }
  const [error, setError] = useState('')
  const [session, setSession] = useState(readSiteSessionToken)
  const key = profile?.provider === 'openai' && hasOfficialImageGroup() && !getSiteKeyAccessError(profile)
    ? profile.apiKey.trim() : ''

  useEffect(() => {
    if (!key) return
    /** 在切换主站登录后重新识别当前 Key，并取消旧会话的查询。 */
    const sync = () => setSession(readSiteSessionToken())
    sync()
    window.addEventListener('storage', sync)
    window.addEventListener('focus', sync)
    return () => {
      window.removeEventListener('storage', sync)
      window.removeEventListener('focus', sync)
    }
  }, [key])

  useEffect(() => {
    setError('')
    const selected = latest.current.profile
    if (!selected || !key || !session || /[*•…]/.test(key)) return
    const controller = new AbortController()
    /** 手动输入停顿后才查找，找到即停；迟到的分页结果不能作用到别的配置、会话或密钥。 */
    const lookup = async () => {
      try {
        let pages = 1
        for (let page = 1; page <= pages; page++) {
          const data = await fetchSiteKeys(selected, page, controller.signal)
          const current = latest.current.profile
          if (controller.signal.aborted || readSiteSessionToken() !== session || current?.id !== selected.id ||
            current.provider !== selected.provider || current.baseUrl !== selected.baseUrl || current.apiProxy !== selected.apiProxy ||
            current.apiKey.trim() !== key) return
          const match = data.items.find((item) => item.key === key)
          if (page === 1) pages = data.pages
          if (match || page >= pages) {
            const tag = match && !getSiteKeyUnavailableReason(match, 'openai') ? match.siteImageKeyTag : undefined
            if (tag !== current.siteImageKeyTag) latest.current.onMatch(key, tag)
            return
          }
        }
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '无法识别图片分组，请重新获取我的密钥')
      }
    }
    const timer = window.setTimeout(() => void lookup(), 350)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [key, session, profile?.id, profile?.baseUrl, profile?.apiProxy])
  return error
}
