import 'dotenv/config'
import linebot from 'linebot'
import axios from 'axios'
import fs from 'node:fs'

const bot = linebot({
  channelId: process.env.CHANNEL_ID,
  channelSecret: process.env.CHANNEL_SECRET,
  channelAccessToken: process.env.CHANNEL_ACCESS_TOKEN,
})

const CWA_KEY = process.env.CWA_KEY
const CWA_URL = 'https://opendata.cwa.gov.tw/api/v1/rest/datastore'

// 明志科技大學 (新北市泰山區工專路84號) 的經緯度
const MCUT = { lat: 25.0326, lng: 121.4197 }

// 平日推播時間 (台灣時間，週六日不推)
// 雨量站每 10 分鐘更新一次，資料發布會晚幾分鐘，
// 所以 9:50 推播時，抓到的大約是「9:40 那一筆」觀測資料
// 想加減時間點，直接改這個陣列就好，訂閱時的按鈕會跟著變
const PUSH_TIMES = [
  { hour: 7, minute: 50 },
  { hour: 9, minute: 50 },
]
// 時間轉成文字，例如 { hour: 7, minute: 50 } → "7:50"
const timeLabel = ({ hour, minute }) => `${hour}:${String(minute).padStart(2, '0')}`
const ALL_LABELS = PUSH_TIMES.map(timeLabel) // ["7:50", "9:50"]

// 測試模式：true = 每 1 分鐘推播一次 (不分時間、不分平假日，推給所有訂閱者)
const TEST_MODE = false

const HELP = `☔ 明志下雨了嗎？
・輸入「下雨」：馬上查明志現在有沒有在下雨
・輸入「訂閱」：選擇平日早上幾點通知你 (${ALL_LABELS.join('、')})
・輸入「我的訂閱」：看目前訂了哪些時間
・輸入「取消訂閱」：不再通知
・輸入「說明」：再看一次這段文字`

// ========== 訂閱者名單 (存成 JSON 檔，重開機也不會不見) ==========
// 格式：{ "使用者ID": ["7:50", "9:50"], ... }
const SUB_FILE = './subscribers.json'
const loadSubs = () => {
  try {
    const data = JSON.parse(fs.readFileSync(SUB_FILE, 'utf8'))
    // 舊版格式是 ["使用者ID", ...]，自動轉成新格式，預設全部時間都推
    if (Array.isArray(data)) {
      return Object.fromEntries(data.map((id) => [id, [...ALL_LABELS]]))
    }
    return data
  } catch {
    return {}
  }
}
const saveSubs = (subs) => fs.writeFileSync(SUB_FILE, JSON.stringify(subs, null, 2))

// ========== 工具：兩點距離 (公里) ==========
const distance = (lat1, lng1, lat2, lng2) => {
  const toRad = (d) => (d * Math.PI) / 180
  const dLat = toRad(lat2 - lat1)
  const dLng = toRad(lng2 - lng1)
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2
  return 6371 * 2 * Math.asin(Math.sqrt(a))
}

// ========== 實際觀測：自動雨量站 (O-A0002-001) ==========
// 找離明志最近、而且有正常資料的雨量站
const getRainObs = async () => {
  const { data } = await axios.get(`${CWA_URL}/O-A0002-001`, {
    params: { Authorization: CWA_KEY },
  })
  const stations = data.records.Station.map((s) => {
    const c = s.GeoInfo.Coordinates.find((c) => c.CoordinateName === 'WGS84')
    return {
      ...s,
      km: distance(MCUT.lat, MCUT.lng, Number(c.StationLatitude), Number(c.StationLongitude)),
    }
  }).sort((a, b) => a.km - b.km)

  for (const s of stations.slice(0, 5)) {
    const r = s.RainfallElement
    const past10 = Number(r.Past10Min.Precipitation)
    const past1hr = Number(r.Past1hr.Precipitation)
    const today = Number(r.Now.Precipitation)
    // 負數 (-99、-998、-999) 代表儀器異常或沒資料，換下一個站
    if (past10 < 0 || past1hr < 0) continue
    return {
      station: `${s.StationName}站 (${s.GeoInfo.TownName}，距明志 ${s.km.toFixed(1)} 公里)`,
      time: s.ObsTime.DateTime.slice(11, 16), // "2026-12-09T10:00:00+08:00" → "10:00"
      past10,
      past1hr,
      today: today >= 0 ? today : null,
    }
  }
  return null
}

// ========== 預報：新北市泰山區 鄉鎮天氣預報 (F-D0047-069) ==========
const getForecast = async () => {
  const { data } = await axios.get(`${CWA_URL}/F-D0047-069`, {
    params: {
      Authorization: CWA_KEY,
      LocationName: '泰山區',
      ElementName: '3小時降雨機率,天氣現象',
    },
  })
  const elements = data.records.Locations[0].Location[0].WeatherElement
  const now = Date.now()
  // 找「現在」所在的時段，找不到就用第一個
  const pick = (name) => {
    const times = elements.find((el) => el.ElementName === name)?.Time || []
    return times.find((t) => new Date(t.StartTime) <= now && now < new Date(t.EndTime)) || times[0]
  }
  const pop = pick('3小時降雨機率')
  const wx = pick('天氣現象')
  return {
    period: `${pop.StartTime.slice(11, 16)}~${pop.EndTime.slice(11, 16)}`,
    pop: Number(pop.ElementValue[0].ProbabilityOfPrecipitation),
    wx: wx?.ElementValue[0].Weather ?? '',
  }
}

// ========== 組合訊息 ==========
const buildMessage = async () => {
  const [obsRes, fcRes] = await Promise.allSettled([getRainObs(), getForecast()])
  const obs = obsRes.status === 'fulfilled' ? obsRes.value : null
  const fc = fcRes.status === 'fulfilled' ? fcRes.value : null
  if (obsRes.status === 'rejected') console.error('雨量站查詢失敗', obsRes.reason.message)
  if (fcRes.status === 'rejected') console.error('預報查詢失敗', fcRes.reason.message)

  let msg = '🏫 明志科大 天氣預報\n\n'
  if (obs) {
    let verdict
    if (obs.past10 > 0) verdict = '☔ 正在下雨！記得帶傘'
    else if (obs.past1hr > 0) verdict = '🌂 這 1 小時內有下過雨，現在暫停'
    else verdict = '☀️ 沒有在下雨'
    msg += `${verdict}\n\n`
    msg += `📡 ${obs.time} 觀測\n`
    msg += `・近 10 分鐘雨量：${obs.past10} mm\n`
    msg += `・近 1 小時雨量：${obs.past1hr} mm\n`
    if (obs.today !== null) msg += `・今日累積雨量：${obs.today} mm\n`
    msg += `・測站：${obs.station}\n`
  } else {
    msg += '📡 雨量站資料查詢失敗\n'
  }
  if (fc) {
    msg += `\n🔮 泰山區預報 (${fc.period})\n`
    msg += `・${fc.wx}，降雨機率 ${fc.pop}%\n`
    if (fc.pop >= 50 && obs && obs.past10 === 0) msg += '・等等可能會下雨，還是帶把傘吧\n'
  }
  msg += '\n資料來源：中央氣象署'
  return msg
}

// ========== 每天定時推播 ==========
// 算出「下一次台灣時間 hour:minute」還有幾毫秒
// (用 UTC 計算，部署到國外主機時區不同也不會錯)
const msUntilNextPush = (hour, minute) => {
  const TW_OFFSET = 8 * 60 * 60 * 1000
  const nowTW = new Date(Date.now() + TW_OFFSET)
  const target = new Date(
    Date.UTC(nowTW.getUTCFullYear(), nowTW.getUTCMonth(), nowTW.getUTCDate(), hour, minute),
  )
  if (target <= nowTW) target.setUTCDate(target.getUTCDate() + 1)
  return target - nowTW
}

// 今天是不是平日 (台灣時間，0 = 週日、6 = 週六)
const isWeekdayTW = () => {
  const day = new Date(Date.now() + 8 * 60 * 60 * 1000).getUTCDay()
  return day >= 1 && day <= 5
}

// label 有給：只推給有訂這個時間的人；沒給 (測試模式)：推給所有訂閱者
const pushToSubscribers = async (label) => {
  const subs = loadSubs()
  const userIds = Object.keys(subs).filter((id) => !label || subs[id].includes(label))
  if (userIds.length === 0) return
  const msg = await buildMessage()
  for (const userId of userIds) {
    try {
      await bot.push(userId, msg)
    } catch (error) {
      console.error('推播失敗', userId, error.message)
    }
  }
  console.log(`${label ?? '測試'} 已推播給 ${userIds.length} 人`)
}

// 每個時間點各自排程，時間到了如果是平日才推，然後再排下一天
const scheduleDailyPush = (time) => {
  const label = timeLabel(time)
  const ms = msUntilNextPush(time.hour, time.minute)
  const totalMin = Math.round(ms / 60000)
  const h = Math.floor(totalMin / 60)
  const m = totalMin % 60
  console.log(`${label} 的推播在 ${h > 0 ? `${h} 小時 ` : ''}${m} 分鐘後`)
  setTimeout(async () => {
    if (isWeekdayTW()) {
      await pushToSubscribers(label).catch(console.error)
    } else {
      console.log(`${label} 今天是週末，不推播`)
    }
    scheduleDailyPush(time)
  }, ms)
}

// 訂閱時的時間選項 (LINE 的快速回覆按鈕，點了會幫使用者送出文字)
const subscribeQuickReply = {
  items: [...ALL_LABELS, '全部'].map((label) => ({
    type: 'action',
    action: { type: 'message', label, text: `訂閱 ${label}` },
  })),
}

// ========== 收到訊息 ==========
bot.on('message', async (event) => {
  try {
    if (event.message.type !== 'text') return
    const text = event.message.text.trim()
    const userId = event.source.userId

    if (text === '訂閱') {
      // 第一步：跳出時間按鈕讓使用者選
      await event.reply({
        type: 'text',
        text: '想要平日早上幾點收到通知？\n(可以分次點，兩個時間都訂)',
        quickReply: subscribeQuickReply,
      })
    } else if (text.startsWith('訂閱 ')) {
      // 第二步：使用者點了按鈕，會送出「訂閱 7:50」或「訂閱 全部」
      const choice = text.slice(3).trim()
      if (choice !== '全部' && !ALL_LABELS.includes(choice)) {
        await event.reply({
          type: 'text',
          text: `沒有「${choice}」這個時間，請從下面選`,
          quickReply: subscribeQuickReply,
        })
        return
      }
      const subs = loadSubs()
      const picked = choice === '全部' ? ALL_LABELS : [choice]
      // 合併原本訂的時間，並照 PUSH_TIMES 的順序排好
      const merged = new Set([...(subs[userId] || []), ...picked])
      subs[userId] = ALL_LABELS.filter((l) => merged.has(l))
      saveSubs(subs)
      await event.reply(
        `✅ 訂閱成功！\n平日 ${subs[userId].join('、')} 會告訴你明志有沒有在下雨\n(週六日不推播)`,
      )
    } else if (text === '我的訂閱') {
      const times = loadSubs()[userId]
      await event.reply(
        times?.length ? `📋 你訂了：平日 ${times.join('、')}` : '你還沒有訂閱，輸入「訂閱」開始',
      )
    } else if (text === '取消訂閱') {
      const subs = loadSubs()
      delete subs[userId]
      saveSubs(subs)
      await event.reply('👋 已取消全部訂閱')
    } else if (/下雨|雨|明志|天氣/.test(text)) {
      await event.reply(await buildMessage())
    } else {
      await event.reply(HELP)
    }
  } catch (error) {
    console.error(error)
  }
})

// 有人加好友時，送出說明
bot.on('follow', async (event) => {
  await event.reply(HELP).catch(console.error)
})

// ========== 保持清醒 (給 Render 免費方案用) ==========
// Render 免費主機 15 分鐘沒收到請求就會休眠，休眠時 setTimeout 不會執行。
// 所以每 10 分鐘打一次自己的公開網址，讓 Render 以為一直有人來訪。
// RENDER_EXTERNAL_URL 是 Render 自動提供的環境變數 (例如 https://xxx.onrender.com)，
// 本機沒有這個變數，就不會執行。
const KEEP_ALIVE_URL = process.env.RENDER_EXTERNAL_URL
const KEEP_ALIVE_MS = 10 * 60 * 1000

const startKeepAlive = () => {
  if (!KEEP_ALIVE_URL) return
  console.log(`保持清醒：每 10 分鐘打一次 ${KEEP_ALIVE_URL}`)
  setInterval(async () => {
    try {
      // linebot 只認得 POST /，GET 會回 404，但只要請求有送到 Render 就算數，
      // 所以不管回什麼狀態碼都當作成功
      const res = await axios.get(KEEP_ALIVE_URL, { validateStatus: () => true })
      console.log(`保持清醒 ping → ${res.status}`)
    } catch (error) {
      console.error('保持清醒 ping 失敗', error.message)
    }
  }, KEEP_ALIVE_MS)
}

// Render 會用環境變數 PORT 指定埠號，本機沒有就用 3000
const PORT = process.env.PORT || 3000
bot.listen('/', PORT, () => {
  console.log(`機器人啟動 (port ${PORT})`)
  startKeepAlive()
  if (TEST_MODE) {
    console.log('⚠️ 測試模式：每 1 分鐘推播一次')
    setInterval(() => pushToSubscribers().catch(console.error), 60 * 1000)
  } else {
    PUSH_TIMES.forEach(scheduleDailyPush)
  }
})
