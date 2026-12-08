import { useEffect, useState, type MouseEvent, type ReactNode } from 'react'
import { gpcOn, loadStatsOff, saveStatsOff } from '../utils/beacon.ts'

/** 문의처. 푸터와 처리방침이 같은 값을 쓴다 */
export const CONTACT_EMAIL = 'chanyong0257@gmail.com'

/** 시행일. 내용을 바꾸면 이 날짜와 10항을 함께 고친다 */
const EFFECTIVE_DATE = '2026년 12월 9일'

const SECTIONS = [
  { id: 'items', title: '처리하는 정보와 목적' },
  { id: 'retention', title: '보관 기간과 파기' },
  { id: 'third', title: '제3자 제공' },
  { id: 'outsourcing', title: '처리 위탁과 국외 이전' },
  { id: 'auto', title: '쿠키 등 자동 수집 장치' },
  { id: 'rights', title: '이용자의 권리' },
  { id: 'safety', title: '안전성 확보 조치' },
  { id: 'officer', title: '개인정보 보호책임자' },
  { id: 'remedy', title: '권익 침해 구제' },
  { id: 'changes', title: '처리방침의 변경' },
] as const

type SectionId = (typeof SECTIONS)[number]['id']

const ITEMS: { kind: string; when?: string; items: string; purpose: string }[] = [
  {
    kind: '접속 기록',
    when: '서비스 이용 시 자동 생성',
    items: 'IP 주소, 접속 시각, 방문자 번호, 검색어와 본 책, 조회한 도서관, 누른 바깥 링크의 종류, 내 도서관 설정이 있는지 여부, 화면 오류 내용, 브라우저·기기 종류, 들어온 경로',
    purpose: '서비스 제공, 과도한 이용 차단, 오류 해결, 이용 통계',
  },
  {
    kind: '위치',
    when: '허용한 경우만',
    items: '현재 위치(위도·경도)',
    purpose: '근처 도서관·서점 찾기. 찾는 데만 쓰고 저장하지 않습니다',
  },
  {
    kind: '의견 보내기',
    when: '보낸 경우만',
    items: '의견 내용, 누른 버튼(위쪽 메뉴 또는 책 상세 아래)',
    purpose: '서비스 개선',
  },
  { kind: '문의 메일', items: '메일 주소, 문의 내용', purpose: '문의 답변' },
]

// 국외 이전 받는 곳(법 제28조의8 제2항: 법인명·국가·항목·목적·기간·연락처)
const TRANSFERS = [
  { name: 'Oracle Corporation', country: '일본', role: '서비스 서버 운영', items: '1항의 정보', period: '2항의 기간 동안', contact: 'https://www.oracle.com/legal/privacy/' },
  { name: 'Cloudflare, Inc.', country: '미국', role: '접속 전달과 보안', items: '접속 기록, 의견 내용과 누른 버튼', period: '전달하는 동안만', contact: 'https://www.cloudflare.com/privacypolicy/' },
]

const REMEDIES = [
  { name: '개인정보 분쟁조정위원회', phone: '1833-6972', site: 'www.kopico.go.kr' },
  { name: '개인정보 침해신고센터', phone: '118', site: 'privacy.kisa.or.kr' },
  { name: '대검찰청', phone: '1301', site: 'www.spo.go.kr' },
  { name: '경찰청', phone: '182', site: 'ecrm.police.go.kr' },
]

const p = 'text-body leading-relaxed text-ink-700'
const note = 'text-meta text-ink-600'
const list = 'list-disc pl-5 space-y-1 ' + p
const cell = 'px-3 py-2.5 align-top text-left max-sm:block max-sm:px-0 max-sm:py-0.5 ' +
  'max-sm:before:block max-sm:before:content-[attr(data-label)] max-sm:before:text-caption max-sm:before:font-semibold max-sm:before:text-ink-500'

/** 처리방침 안의 "사용 통계 보내지 않기" 스위치. 보낼 때마다 이 값을 읽어 이미 열린 다른 탭도 다음 전송부터 멈춘다 */
function StatsSwitch() {
  const [off, setOff] = useState(loadStatsOff)
  const [failed, setFailed] = useState(false)
  const gpc = gpcOn()
  return (
    <div className="mt-3 rounded-xl border border-ink-100 px-4 py-3.5">
      <label className="flex min-h-11 cursor-pointer items-center gap-3 text-body font-semibold text-ink-900">
        <input
          type="checkbox"
          role="switch"
          checked={off}
          onChange={e => {
            const next = e.target.checked
            const saved = saveStatsOff(next)
            setFailed(!saved)
            if (saved) setOff(next)
          }}
          aria-describedby={gpc ? 'stats-switch-note stats-switch-gpc' : 'stats-switch-note'}
          className="h-5 w-5 accent-primary"
        />
        사용 통계 보내지 않기
      </label>
      <p id="stats-switch-note" className={`mt-1 ${note}`}>
        켜면 위 기록과 방문자 번호를 보내지 않고 이 브라우저에 저장된 번호를 지웁니다. 브라우저의 추적 거부 신호(GPC)도 따릅니다.
        사이트 데이터를 지우거나 오래 방문하지 않으면 브라우저가 이 설정을 지울 수 있습니다.
      </p>
      {gpc && <p id="stats-switch-gpc" className={`mt-1 ${note}`}>이 브라우저는 추적 거부 신호를 보내고 있어 지금도 보내지 않습니다.</p>}
      {failed && <p role="alert" className={`mt-1 ${note}`}>이 브라우저는 사이트 데이터 저장을 막아 설정을 저장하지 못했습니다.</p>}
    </div>
  )
}

function Section({ id, children }: { id: SectionId; children: ReactNode }) {
  const n = SECTIONS.findIndex(s => s.id === id) + 1
  const title = SECTIONS[n - 1].title
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="mt-8 scroll-mt-20 md:scroll-mt-24">
      <h2 id={`${id}-title`} className="mb-2.5 text-title font-bold text-ink-900">{n}. {title}</h2>
      {children}
    </section>
  )
}

/** 개인정보 처리방침(개인정보 보호법 제30조, 시행령 제31조의 기재 사항을 쉬운 말로) */
export function PrivacyPage() {
  useEffect(() => {
    const previous = document.title
    document.title = '개인정보 처리방침 · CheckBook'
    // 공유된 /privacy#officer처럼 해시가 있으면 그 항목으로, 없으면 맨 위로
    const target = window.location.hash ? document.getElementById(window.location.hash.slice(1)) : null
    if (target) target.scrollIntoView()
    else window.scrollTo(0, 0)
    return () => { document.title = previous }
  }, [])

  // 목차는 방문 기록을 쌓지 않고 그 항목으로 옮겨 간다(누를 때마다 쌓이면 헤더 '뒤로'를 여러 번 눌러야 이전 화면으로 간다)
  function jumpTo(e: MouseEvent<HTMLAnchorElement>, id: SectionId) {
    const target = document.getElementById(id)
    if (!target) return
    e.preventDefault()
    target.scrollIntoView({ behavior: 'smooth' })
    window.history.replaceState(window.history.state, '', `#${id}`)
  }

  return (
    <div className="mx-auto max-w-[720px] sm:px-4 sm:py-6 md:px-6 md:py-8">
      <article className="bg-white border-ink-100 px-4 py-5 sm:rounded-2xl sm:border sm:px-5 sm:py-6 md:px-9 md:py-8">
        <h1 className="text-heading md:text-heading-lg font-bold text-ink-900">개인정보 처리방침</h1>
        <p className="mt-1.5 text-meta text-ink-600">시행일: {EFFECTIVE_DATE}</p>

        <p className="mt-5 rounded-xl bg-accent-soft px-4 py-3.5 text-body font-semibold text-accent-strong">
          CheckBook은 회원가입이 없고 이용에 이름·연락처가 필요 없습니다. 위치는 근처 도서관을 찾는 데만 쓰고 저장하지 않습니다.
        </p>
        <p className={`mt-4 ${p}`}>
          CheckBook(이하 "서비스")은 개인정보 보호법 제30조에 따라 이용자의 개인정보를 어떻게 처리하는지 알리고, 관련 문의를 빠르게
          처리하기 위해 이 처리방침을 둡니다.
        </p>

        <nav aria-label="목차" className="mt-5 rounded-xl bg-ink-50 px-4 py-3.5">
          <p className="mb-1.5 text-label font-semibold text-ink-600">목차</p>
          <ol className="list-decimal pl-5 sm:columns-2 sm:gap-6 text-meta leading-relaxed">
            {SECTIONS.map(s => (
              <li key={s.id}>
                <a href={`#${s.id}`} onClick={e => jumpTo(e, s.id)} className="text-ink-700 hover:underline underline-offset-2">{s.title}</a>
              </li>
            ))}
          </ol>
        </nav>

        <Section id="items">
          <table className="w-full border-collapse text-meta text-ink-700">
            <thead className="max-sm:sr-only">
              <tr className="bg-ink-50 text-label font-semibold text-ink-600">
                <th scope="col" className="px-3 py-2.5 text-left">구분</th>
                <th scope="col" className="px-3 py-2.5 text-left">항목</th>
                <th scope="col" className="px-3 py-2.5 text-left">목적</th>
              </tr>
            </thead>
            <tbody>
              {ITEMS.map(item => (
                <tr key={item.kind} className="border-b border-ink-100 max-sm:mb-2 max-sm:block max-sm:rounded-xl max-sm:border max-sm:px-3 max-sm:py-2.5">
                  <th scope="row" data-label="구분" className={`${cell} font-semibold text-ink-900`}>
                    {item.kind}
                    {item.when && <span className="block font-normal text-label text-ink-600">({item.when})</span>}
                  </th>
                  <td data-label="항목" className={cell}>{item.items}</td>
                  <td data-label="목적" className={cell}>{item.purpose}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>

        <Section id="retention">
          <ul className={list}>
            <li>
              <strong className="font-semibold text-ink-900">접속 기록</strong>: 14일 뒤 자동으로 삭제합니다. 이용 통계를 위해 IP와 방문자 번호를
              알아볼 수 없게 바꾼 자료만 남기며, 이 자료도 일정 양을 넘으면 오래된 것부터 삭제합니다.
            </li>
            <li><strong className="font-semibold text-ink-900">방문 통계</strong>: 방문자 번호와 이용한 날짜를 35일 뒤 자동으로 삭제합니다.</li>
            <li>
              <strong className="font-semibold text-ink-900">서비스 작동 기록</strong>: 오류 해결을 위해 검색어와 일부를 가린 IP가 남을 수 있으며,
              일정 양을 넘으면 오래된 것부터 삭제합니다.
            </li>
            <li><strong className="font-semibold text-ink-900">위치</strong>: 저장하지 않습니다.</li>
            <li>
              <strong className="font-semibold text-ink-900">의견 보내기</strong>: 받은 뒤 1년이 지나면 자동으로 삭제합니다. 백업 사본에서는 그 뒤
              보통 7일 안에 지워집니다(백업이 실패하는 동안에는 늦어질 수 있습니다).
            </li>
            <li><strong className="font-semibold text-ink-900">문의 메일</strong>: 답변을 마친 뒤 6개월 안에 삭제합니다.</li>
          </ul>
          <p className={`mt-2 ${p}`}>보관 기간이 지난 정보는 복구할 수 없게 지체 없이 삭제합니다.</p>
        </Section>

        <Section id="third">
          <p className={p}>이용자의 개인정보를 제3자에게 제공하지 않습니다.</p>
        </Section>

        <Section id="outsourcing">
          <p className={p}>서비스 운영을 위해 아래 업체에 처리를 맡기며, 이 과정에서 정보가 국외로 전송됩니다.</p>
          <ul className={`mt-2 ${list}`}>
            {TRANSFERS.map(t => (
              <li key={t.name}>
                <strong className="font-semibold text-ink-900">{t.name}</strong>({t.country}): {t.role} · {t.items} · {t.period}
                {' · '}
                <a href={t.contact} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-ink-900">
                  개인정보 문의
                </a>
              </li>
            ))}
          </ul>
          <p className={`mt-2 ${note}`}>서비스를 이용하는 동안 인터넷으로 전송되며, 서비스 제공에 꼭 필요해 거부하면 이용할 수 없습니다.</p>
        </Section>

        <Section id="auto">
          <p className={p}>
            최근 검색어와 내 도서관 설정은 이 기기의 브라우저에 저장되며, 저장한 도서관은 소장 여부를 조회할 때만 서버로 전송됩니다.
            브라우저의 사이트 데이터 삭제로 지울 수 있습니다.
          </p>
          <p className={`mt-2 ${p}`}>
            서비스 개선을 위해 누른 바깥 링크의 종류(도서관 사이트, 서점 등), 내 도서관 설정이 있는지 여부, 화면 오류 내용을 접속 기록으로
            남깁니다. 방문자 수를 세기 위해 무작위 방문자 번호를 이 기기의 브라우저에 저장하고 화면 오류를 뺀 기록과 함께 보냅니다.
          </p>
          <StatsSwitch />
          <p className={`mt-3 ${note}`}>접속 보안을 위해 Cloudflare가 자동화된 접근(봇)을 가려내는 쿠키를 둘 수 있습니다.</p>
          <p className={`mt-2 ${note}`}>
            지도는 카카오 지도를 사용합니다. 지도를 볼 때 브라우저가 카카오에 직접 접속하며, 이 정보는 카카오의 개인정보 처리방침을 따릅니다.
          </p>
        </Section>

        <Section id="rights">
          <p className={p}>
            이용자는 언제든지 자신의 개인정보 열람·정정·삭제·처리정지를 요청할 수 있으며, 법정대리인이나 위임받은 사람을 통해서도 요청할 수
            있습니다. 아래 메일로 요청하면 10일 안에 답변합니다.
          </p>
          <p className={`mt-2 ${note}`}>
            회원 정보가 없어 접속 기록만으로는 본인을 확인하기 어려울 수 있습니다. 이 경우 접속한 날짜와 시각 등 확인에 필요한 정보를 함께 알려 주세요.
          </p>
        </Section>

        <Section id="safety">
          <ul className={list}>
            <li>이용자와 서비스 사이의 통신을 암호화합니다.</li>
            <li>서버 관리 권한은 운영자만 갖습니다.</li>
            <li>보관 기간이 지난 기록은 자동으로 삭제합니다.</li>
          </ul>
        </Section>

        <Section id="officer">
          <p className={p}>개인정보 처리에 관한 문의, 열람 청구, 불만 처리는 아래로 연락해 주세요.</p>
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-xl border border-ink-100 px-4 py-3.5 text-body">
            <dt className="text-ink-600">책임자</dt>
            <dd className="text-ink-900">CheckBook 운영자</dd>
            <dt className="text-ink-600">메일</dt>
            <dd>
              <a href={`mailto:${CONTACT_EMAIL}`} className="font-semibold text-primary hover:text-primary-dark underline underline-offset-2">
                {CONTACT_EMAIL}
              </a>
            </dd>
          </dl>
        </Section>

        <Section id="remedy">
          <p className={p}>개인정보 침해에 대한 상담이나 분쟁 해결이 필요하면 아래 기관에 문의할 수 있습니다.</p>
          <ul className={`mt-2 ${list}`}>
            {REMEDIES.map(r => (
              <li key={r.name}>{r.name}: (국번 없이) {r.phone} · {r.site}</li>
            ))}
          </ul>
        </Section>

        <Section id="changes">
          <p className={p}>이 처리방침은 {EFFECTIVE_DATE}부터 적용됩니다. 내용이 바뀌면 이 페이지에 시행일과 함께 알립니다.</p>
          <p className={`mt-2 ${note}`}>
            2026년 12월 7일 판과 달라진 점: 방문자 번호를 브라우저에 저장해 보내고 35일 동안 보관합니다(1·2·5항). Cloudflare의 보안 쿠키를
            적었고 처음 방문 뒤 지난 기간은 더 모으지 않습니다.
          </p>
        </Section>
      </article>
    </div>
  )
}
