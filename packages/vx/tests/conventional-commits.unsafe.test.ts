// A PR's title and every commit it adds are Conventional Commits headers
// (scripts/conventional.ts): the repo squash-merges, so main's subject is the
// title and its body the commits', and the release notes and version read them.
// CI's PR runs pass the title and the PR's base and head; a push to main
// (already checked as a PR) and a local gate pass none, and the rows have
// nothing to judge there.
//
// `.unsafe`: it asks git for the PR's commits, and a sandboxed shard has no git.
import path from 'node:path'
import { expect, it } from 'bun:test'
import {
  conventionalError,
  landedHeads,
  landsByMerge,
  squashBreakingError,
} from '../scripts/conventional.js'
import { commitsBetween } from '../scripts/release-notes.js'
import { fetchHistory } from './helpers/history.js'

const title = process.env['VX_PR_TITLE'] ?? ''
const base = process.env['VX_PR_BASE'] ?? ''
const head = process.env['VX_PR_HEAD'] ?? ''
if (base !== '') fetchHistory(path.resolve(import.meta.dir, '..'))

it("the PR's title is a Conventional Commits header", () => {
  if (title === '') return
  expect(conventionalError(title)).toBeNull()
})

// A mega branch's own commit made before this row knew mega branches; its
// subject cannot change without rewriting the branch every landed PR
// shares (2026-10-28).
const KNOWN = new Set([
  // #6595's lost-entry fix, pushed before its subject was cut: 76 chars.
  '8d7cfc1d7d37f857a031a64cd9430ec2d0abd59a',
  // #6595's sign-in fix, pushed before its subject was cut: 75 chars.
  'e84c1f7be6da08ee5f79296baa8a3dd2ea6f2232',
  // Two lock follow-ups in #6638's branch, on main since #6626: 74 and 76 chars.
  'd298cd3fcfa2a42088843865c09e366f6916f16a',
  '9085725183292485369a3ee702c457bfc91b319d',
  // #6445's module page commit, pushed before its subject was cut: 72 chars.
  '1d91d23eedee0e3576586f140b24bebf6fa8cc42',
  // The shared-store rows fix, pushed before its subject was cut: 72 chars.
  'b2d11c34994187e3c6a92d2ffe7022cfc662d1c7',
  // #6435's, 73 chars; the branch takes no force push.
  'a248d94c2e8ab126d1184750a902e6cd04f7f6c0',
  // #6425's leftover-directory fix, pushed before its subject was cut: 73 chars.
  '7c2ba4360398c296208f329aea6cde3c7d32b383',
  // #6247's worktree-top fix, pushed before its subject was cut: 72 chars.
  'e0772ce768d0a27263a6c530c737642125b87c57',
  // #6108's asked-worker cancel fix, pushed before its subject was cut: 73 chars.
  'f63a1f42cc999fa4dde0635774e4310f97c72a05',
  // #6143's review follow-up, pushed before its subject was cut: 72 chars.
  'a0950cbfec3a4c2199f13afb0a4b915568e0fbd8',
  // #6039's link-target fix, pushed before its subject was cut: 72 chars.
  '4dc595fe3f7a3878eb11716c4b31a1d1158297b0',
  // #6039's kept-outputs fix, pushed before its subject was cut: 72 chars.
  'fa502bff8b192b0ef7b8f9c9ce78f606007750fb',
  // #6039's review follow-up, pushed before its subject was cut: 73 chars.
  'adfd91449921ed4ea0472e7913318173e8a08676',
  // #6039's uncached-input fix, pushed before its subject was cut: 76 chars.
  '965d45618b30009247b49ff0dcecd6a36c11b39f',
  // #6030's dependant-addition fix, pushed before its subject was cut: 77 chars.
  '62814a31ffeeda06d0742e8605c43d3d1cec5d47',
  // #6025's unkeyed-dependency fix, pushed before its subject was cut: 73 chars.
  '58167f6975b2d3f82adf928f3acd79e7696ca2f0',
  // #6018's kept-outputs fix, pushed before its subject was cut: 73 chars.
  '478971828a4b6ea0153602f1bd39ea8a89fb2023',
  // #6002's transitive upstream fix, pushed before its subject was cut: 73 chars.
  'e0ea4e21ae46294399107c89c8ab9eadf31e71e6',
  // #5957's workspaceFiles link fix, pushed before its subject was cut: 72 chars.
  'b43d53ff82b5c4b2f277d217ec6917f5e56956ca',
  // #5949's brace-alternative fix, pushed before its subject was cut: 72 chars.
  '5ac979c1a42f7c36f10636677fe3eeaec4b1fce9',
  // #5913's --profile fix, pushed before its subject was cut: 73 chars.
  '70dd512d8660b661c0d1d65dd73b7b6edf783768',
  // #5892's CI-law fix, pushed before its subject was cut: 82 chars.
  '1a78794eca7996e4e0d960cbe4e8096161193fdf',
  // #5921's not-saved warning, pushed before its subject was cut: 73 chars.
  'd3ad763d0971e87cf991d0bd061e518720845d18',
  // #5861's test follow-up, pushed before its subject was cut: 72 chars.
  '9711def312acf6053878317aee7ede2b7f565d34',
  // #5861's inputs.tasks refusal, pushed before its subject was cut: 72 chars.
  'dc86634f55b60f946a83a771f804ff09b8191c06',
  // #5878's samples commit, pushed before its subject was cut: 72 chars.
  'eec979c5095e82856fe89a7dabe45c1f759cc29b',
  // #6498's formatting commit, typed `style:`; the branch takes no force push.
  'e0bd046ce3df5300642bd40ca4a8fc9c1e2e43c7',
  // #5857's docs commit, pushed before its subject was cut: 73 chars.
  '43f425aaef22213753a90394a7f7d945cf11e241',
  // #5813's nx and vite-task refusal, pushed before its subject was cut: 74 chars.
  '73e676f94385094b01b16c37783d8a10d93efcad',
  // #5791's project-name fix, pushed before its subject was cut: 72 chars.
  'e737bc3d8df0c4ab1974962371aed105d472d678',
  // #5651's restore fix, pushed before its subject was cut: 74 chars.
  'a9fb2687cedf98c55d5c0ccc0e4968d8d55b9117',
  // #5635's formatting commit, typed `style:`; the branch takes no force push.
  'cf41e966cdd6f9107b8f1a88bcdf03c6ce9e35b1',
  // #5631's spool fix, pushed before its subject was cut: 73 chars.
  '843816d378e709f41a44e7666033ea214466d473',
  // Pushed straight to the 2026-11-25 day branch, typed `style:`.
  'b7ff3eac0d87d1c7d734d511023e96f0a9a6f39f',
  // #5625's formatting commit, typed `style:`.
  '09f813e0c51ef803326f1cda6fbff44407d3a329',
  // Pushed straight to the 2026-11-23 day branch: `style:` types and long subjects.
  '5b353493c2f5fe0468d87dbf298c8c5bf04e752b',
  '4fceceb23758d3b700b910816924f06194517068',
  '12e1934b08add02d028fbf116e837b3b37062698',
  '274e3b35087e6c6d83c5a52e67562cb0b38910f5',
  'b5dd3192cda58c469001a16d391faeed199cff5f',
  '91725cd331c7060eb78c0328d6b1ec08b46ad148',
  'c026a4503eac598e52d8918174952ac04e5e0729',
  'b8b079ba5caef830148eb8cc3af15f90e6db1bb7',
  '0277876322badd54344f32624a0580a416bf65df',
  '281f070d41f8f697e0402910dae8ebfbb3dc1117',
  // #5582's CI-fix commit, pushed before its subject was cut: 75 chars.
  '1e50db101acaa00e458c6c4aab8229645da984e7',
  // #5584's glob-read report fix, pushed before its subject was cut: 74 chars.
  '8ffd0004d54919f4afd250171fba3099772b48e5',
  // #5570's write-back directory fix, pushed before its subject was cut: 72 chars.
  '4632ae32b8bb27c5e9d51d9817707277a787625e',
  // #5524's bytecode temp cleanup fix, pushed before its subject was cut: 73 chars.
  '875b9fd482cecf5ac90fefe2e7c40c6813d263ea',
  // #5501's vx-migrate starter fix, pushed before its subject was cut: 74 chars.
  '56688fda97127f98192fa442240cfa21f826c419',
  // #5478's site vx why tables commit, pushed before its subject was cut: 73 chars.
  'c46806b9327cbf83be3646836270a37c983aa726',
  // #5453's ignored-output fix, pushed before its subject was cut: 79 chars.
  '5fe99e54a511de963a42f9465d77fac5b87b35ec',
  // #5452's sandbox-path fix, pushed before its subject was cut: 74 chars.
  '8eaa06619f68173394b5fc0a57861b2e401349fc',
  // #5251's old-core fix for vx-history, pushed before its subject was cut: 76 chars.
  '3a50a99503149449d51d3c073a798259e9b30af4',
  // #5222's package-graph doc fix, pushed before its subject was cut: 77 chars.
  '448d9031eeff318573375251311ab8dcd5a09ec7',
  // The worker-bytes paragraph split, pushed with its body line as the subject.
  '028652fd3d3f00b7b7bd95678edfcd6ae7d81f83',
  // The retry committed-output fix, pushed before its subject was cut: 73 chars.
  '843709e7f54a865711beb4c145511720f367feb8',
  // The read-only plugin views' commit, pushed before its subject was cut: 73 chars.
  '0e2d40c8471e028a28719f1522bd48d08c037729',
  // The CLI verb fixes' commit, pushed before its subject was cut: 72 chars.
  '787cd2e8f4d87f875e961983aff1f5c09aaa61c1',
  // #5123's migrate stale-hit fix, pushed before its subject was cut: 74 chars.
  '2eee96a62fd9218431f3105a7d26e6249b88993e',
  // #5113's v54 doc pins, pushed before its subject was cut: 74 chars.
  '02a96fb35f0ec5ea898976f571e9d6afec16f965',
  // #5044's dead-source-glob commit, pushed before its subject was cut: 74 chars.
  '0c01008f271ea5a2b11225131eb907a2a11e712e',
  // #5044's site troubleshooting quote fix: 73 chars.
  '42f6dd13749cac4897a212cca02e69082c8e5fd6',
  // #5044's vx why pointer fix: 75 chars.
  '652a7e6686a0ec53ceee50e8b2644ae2e80e8c02',
  // The conformance page's coverage drop, pushed before its subject was cut: 76 chars.
  '07826d51a0d3c97cfe85b518c92635ada75560c7',
  // #4909's first commit, pushed before its subject was cut: 82 chars.
  'c06443abb95ae880949aa349802eaade1c58b144',
  '92f8f41369c5c8ebe41934bb31c8eeddda32b1a1',
  // The second mega branch's, made before the row held it: `style`, a type the row does not take.
  '9f41d72685a623eccfff8dd8a49dda186e273029',
  // The second mega branch's, made before the row held it: 73 chars.
  'c5358fbd580ce677ea0a3c8a6a73f2930ab57cfc',
  // The second mega branch's, made before the row held it: 73 chars.
  'eb5d140c535e81a10e0866f130481efd96bc2aaa',
  // The second mega branch's, made before the row held it: 72 chars.
  '19f7794f03db4adcab11bf4c63b9be304710765b',
  // The second mega branch's, made before the row held it: 74 chars.
  '03b5f2b96e21e06835e47d3a5d64a01c56fac53b',
  // The second mega branch's, made before the row held it: 72 chars.
  'f242774d84b4eb544ae20ee6b21771698b0fa547',
  // The second mega branch's, made before the row held it: 73 chars.
  'e61b3fff6e0f3d450ec219225cca093dd9f4793e',
  // The second mega branch's, made before the row held it: 73 chars.
  'a8df2225a47b612e2ff63cd1831d436b3a926132',
  // The second mega branch's, made before the row held it: 72 chars.
  'a2d4705b49ed44cdf594ba47ed8060eb3d380aae',
  // The third mega branch's, pushed before the row ran on it: 74 chars.
  'fec78038896ceb121683a351eedd9cd9b0cb65a6',
  // The third mega branch's, pushed before the row ran on it: 76 chars.
  'd51dc5aadebfd242b98a2fd82b142ec312415502',
  // The third mega branch's, pushed before the row ran on it: 72 chars.
  '37f3a825a627e6d675318aa96eac671f21441d6f',
  // A turbo pass 2 chunk's, folded before the row ran on it: 74 chars.
  'ff8e78d50c1cfc92f23a000997e0966aa0c0d551',
  // Chunk pA's, folded before the row ran on it: 74 and 72 chars.
  'c4fb2047d4ee0bb68da45db241b0b38ac87fed12',
  '35ccab7810060f0eb477fd68f74b447d8b6c3013',
  // The task-load gate's, pushed before its subject was cut: 72 chars.
  '8c5d2cb4612c61737de9937b997e99faf5f190b1',
  // The third mega branch's, pushed before the row ran on it: 72 chars.
  '163e07ec32743c7b8eca637e09c4175d461e7952',
  // The third mega branch's, pushed before the row ran on it: 74 chars.
  'adf8df0351495c9f0c46a53aee2d2fa0bbabc70e',
  // The third mega branch's, pushed before the row ran on it: 72 chars.
  '4879901a4b8894e8c8c08b9f222a86c96eb69958',
  // The third mega branch's, pushed before the row ran on it: 72 chars.
  '50578c5b85f341e79f4b860af185f9430959d000',
  // The third mega branch's, pushed before the row ran on it: 73 chars.
  '52a75ee137857c008f951bff6249f59e454f78a5',
  // The third mega branch's, pushed before the row ran on it: 73 chars.
  'a91621c9fa0979287670970e03c194085cff658c',
  // #5691's Turbo negation fix, pushed before its subject was cut: 74 chars.
  '067c14acb101a4fe3090e6ae7d55892ebe0e0e26',
  // #4893's, pushed with `style`, a type the row does not take; the branch takes no force push.
  '67926096fc590900362a8b9096ad6b005b33bd60',
  // #4906's, pushed before the row ran on it: 72 chars; the branch takes no force push.
  '29647776ab6b220eafe7ab18ffefde5ea22e5391',
  // #4927's, 72 chars; the branch takes no force push.
  'a451b5d4095c420400082fc8443e637706562f04',
  // #4933's, 76 chars; the branch takes no force push.
  '117c2316c067b309be0b5a2df0ba2b8a7c671c78',
  // #4943's, 73 chars, closed; its commits ride the branch, which takes no force push.
  '0b824af206d900ff321fe01b4e26614431598165',
  // #4944's, 73 chars; the branch takes no force push.
  '010ceaec9459d1ab5133486a008076a61c0be18d',
  // #4954's, 72 chars; the branch takes no force push.
  'c92c5272220be7ce8b3371e485948819e3b5a6d8',
  // #4988's, 72 chars; the branch takes no force push.
  'ee28e8170e812e6596777ce3e0ddcdbe8b8a8af3',
  // #5048's, 72 chars; the branch takes no force push.
  '3cec53022bde9f3c63592509a1f2ee6b60087acd',
  // #5048's, 78 chars; the branch takes no force push.
  '62e8ba1558da069b7e201a43de7a8f577c61f6ad',
  // #5050's, 72 chars; the branch takes no force push.
  'ac67d49d0182a5d066ef79be5cbe664d8d18f21d',
  // #5050's, 75 chars; the branch takes no force push.
  '11bada098e010efa3031faae4a5458d2724f59ed',
  // #5049's, 72 chars; the branch takes no force push.
  '0264bf0118d8c77550f1b764bb345dc5ba2d9dbf',
  // #5067's, 73 chars; the branch takes no force push.
  'f1d846e6c771f173a2614587a83b502c0b98fe4d',
  // #5078's, 72 chars; the branch takes no force push.
  '86c8e5262993ad10ada2e65b5ebde7f5f098b4f6',
  // #5104's, type style; the branch takes no force push.
  'a44b8b967f2da77043670c960504325915286cf4',
  // #5065's three `wip` commits; the branch takes no force push.
  'bea041bc4005450e12f902bcf9d8b5234532f89f',
  '62b13c98e22d6ac9b9ee41fa9a8ce3a1df406c37',
  '81d3b6f52424a708d4bc4863f4f28b8506eca215',
  // #5151's, 72 chars; the branch takes no force push.
  '7effceb8134385018f9cd443d0dfeedd05c4c607',
  // #5151's ctime-message fix, 72 chars; pushed before its subject was cut.
  '8f3c5a2fc288f1b2c75023e09e694117676c86bb',
  // #5183's, type style; the branch takes no force push.
  '1d6cc432ed9b6eae38b0e31563eb392e89545ea1',
  // #5268's, 73 chars; streams build on the branch, which takes no force push.
  '1d00aa32c5141e5f967eb2e382f2e32973eabe71',
  // #5302's, 72 chars; the branch takes no force push.
  'be261c174923428476c00fea31189afde114865a',
  // #5377's, type style; the branch takes no force push.
  'fd114b3e5093f3e2fcaea483b3a2d22a296774f5',
  // #5383's, 73 chars; the branch takes no force push.
  '097cc74e9dae38f656af626eaa5f8e222f46bb16',
  // #5386's, type style; the branch takes no force push.
  'a8ff13f3fca2945ad7c721dcc6355b5e90a517f9',
  // #5402's, type style; the branch takes no force push.
  '27cdf07dbccde44938573ce434315cc852da1389',
  // #5421's, type style; the branch takes no force push.
  'e325b97cab7436e1732a73e5429056724e825725',
  // The turbo tsc -b reach TODO's, 76 chars; the branch takes no force push.
  '15b5fa0fec83c992aeb326c70951e938d6882cf6',
  // #5449's, 74 chars; the branch takes no force push.
  'db5f990187271b1db42e3c972ca7364113bd0d4e',
  // #5445's, 72 chars; the branch takes no force push.
  '57f44930de264d7744159dc8c3212e65c888b699',
  // #5455's, 74 chars; the branch takes no force push.
  '062ca19175a692062a2e5340378b0909bb395740',
  // #5483's, type style; the branch takes no force push.
  '5408f8c0397e704aa16cc657df419bc468ba2fcf',
  // #5518's, 73 chars; the branch takes no force push.
  '10cae29ed04d314ecce35b5dee17832f1a6f0179',
  // #5530's, 74, 75 and 76 chars; the branch takes no force push.
  '86e6258f3cd57d48888c81e1cb3984076947d137',
  '6314c5b1387222b10167ea59598471c0a3906769',
  '7b0d71eb8e6e02fc8423a008d76b3537649b1849',
  // #5545's, 73 and 72 chars; the branch takes no force push.
  '438ad754061e2cc0bc8627b2ad404f29faba0718',
  '07efe75ec60e6dc3af54374d450694166c128603',
  // #5565's, type style; the branch takes no force push.
  'b7565359e45c5be3d672b11dc562f5923b227839',
  // #5585's, 74 chars; the branch takes no force push.
  'f785f34a0d367c90e2d0969a813f689c4308f83d',
  // The day branch's 1.0 contract docs, 76 chars; the branch takes no force push.
  '60355a319431b3a087193b39a0c4e9f97a9c550b',
  // The running patterns' re-record, pushed before its subject was cut: 75 chars.
  '1825528332bc787dab1ca8516117c344e4987903',
  // alpha/2026-11-26's, 72 to 75 chars; the branch takes no force push.
  '679a59865d4ea1420105299143bddd8c3910a551',
  '01f5c08bd1f86084ca57b27bfbef52cf12291326',
  '941c6777bdf7b5b6af1276e3651a875878b36269',
  'e652b1b2efa4386dfa6dd4cd5c719ab9e020b1a2',
  '10cc2d85b2bf171ed64a0f9baa82bba7f67c13ed',
  '6045bc073749e8b9fdc393b474a296400c08f005',
  '742072fc41404c5c94059fb8505b4d7be0083f4d',
  'c93a85cf4894bb6f23390b6ef6185551c137495f',
  // #5858's docs commit, 72 chars; the branch takes no force push.
  '13d5835566238f3e0435e9d2269936eaf62ceb32',
  '9c15233a70d904246c31c73f2c4f5daef02917f1',
  // #5938's output refusal fix, 72 chars; the branch takes no force push.
  '19bb70bce65b5b340c619ff7426b9caecabf00c9',
  // #6024's benchmarks trim, 73 chars; the branch takes no force push.
  'a083f08bda51985f7e50f5774dd8d9af76c911a1',
  // #6106's empty-workers fix, 72 chars; the branch takes no force push.
  '9af129d570f856cb8f0e03849fee1a5b42cda239',
  // #6106's benchmark case, 73 chars; the branch takes no force push.
  'ef9b58ad5e69d219fcf1954a88b8da8963149d27',
  // #6223's, type style; the branch takes no force push.
  'bad2b3ba46a3d3352cefb7c20e26ecf36e8a1a51',
  // #6521's conformance sort, 75 chars; the branch takes no force push.
  '231f31f2459af752d8b8574d860c2648121c6c19',
  // #6619's cache server and restore fixes, 73 chars; the branch takes no force push.
  '1c857e9ff32fb9b157f7dd531225d23697aed2ca',
  '6664c278668c547be51fffa0fb77f4759e3ceec8',
])

it('every commit the PR adds has a Conventional Commits subject', () => {
  if (base === '' || head === '') return
  const cwd = path.resolve(import.meta.dir, '..')
  // A PR a mega branch lands was held to this row in its own run, its
  // squash title standing for its commits: only the branch's own are judged.
  const landed = landedHeads(base, head, cwd)
  const r = Bun.spawnSync(
    [
      'git',
      'log',
      '--no-merges',
      '--format=%H %s',
      `${base}..${head}`,
      ...landed.map((h) => `^${h}`),
    ],
    { cwd },
  )
  expect(r.exitCode).toBe(0)
  const bad = r.stdout
    .toString()
    .split('\n')
    .filter((l) => l !== '' && !KNOWN.has(l.slice(0, l.indexOf(' '))))
    .flatMap((l) => {
      const subject = l.slice(l.indexOf(' ') + 1)
      const why = conventionalError(subject)
      return why === null ? [] : [`${l}: ${why}`]
    })
  expect(bad).toEqual([])
})

it('the squash lands as many breaking commits as the branch holds', () => {
  if (title === '' || base === '' || head === '') return
  if (landsByMerge(base, head, path.resolve(import.meta.dir, '..'))) return
  const commits = commitsBetween(base, head, path.resolve(import.meta.dir, '..'))
  expect(squashBreakingError(title, commits)).toBeNull()
})
