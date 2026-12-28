# Changelog

All notable changes to this project are documented here, generated automatically from the [Conventional Commits](https://www.conventionalcommits.org/) by [semantic-release](https://github.com/semantic-release/semantic-release).

## [1.43.6](https://github.com/maxgfr/webindex/compare/v1.43.5...v1.43.6) (2026-12-28)


### Bug Fixes

* **firecrawl:** update Firecrawl image to 2.11.989 ([#96](https://github.com/maxgfr/webindex/issues/96)) ([bfc6151](https://github.com/maxgfr/webindex/commit/bfc6151b2bb6d37facbd5e1214da4e147f942706))

## [1.43.5](https://github.com/maxgfr/webindex/compare/v1.43.4...v1.43.5) (2026-12-24)


### Bug Fixes

* **cache:** do not renew a text when the page redirects elsewhere ([031e097](https://github.com/maxgfr/webindex/commit/031e09757c0f4b124ebe5e201548eff520a246d0))
* **charset:** ignore a charset declared in a comment ([16951ac](https://github.com/maxgfr/webindex/commit/16951ac4cd8f64d3959b587a739a4a4cf43a358e))
* **cite:** do not read a comment opener shown as code as a comment ([900284e](https://github.com/maxgfr/webindex/commit/900284e0830b75c89298d9c5b200afa0f85388f5))
* **cite:** keep a line of code inside the claim it belongs to ([c4fba81](https://github.com/maxgfr/webindex/commit/c4fba81e5a6f90e2db535f3b5a432cd75f803bb0))
* **cite:** read a report with Windows line endings as with Unix ones ([befef36](https://github.com/maxgfr/webindex/commit/befef36e09c24ef94adf57ae877cd0fe9649c538))
* **crawl:** ask no more hosts for robots.txt at once than pages are read ([f778ca7](https://github.com/maxgfr/webindex/commit/f778ca7c4f12b9a3a03e320ebd543b6bd4f745bd))
* **html:** decode the references a browser reads without a semicolon ([6bc592a](https://github.com/maxgfr/webindex/commit/6bc592a7e05b1933eb16b92ce89a759ff25f25f2))
* **html:** drop an invisible character written as itself, as its reference is ([b6d5222](https://github.com/maxgfr/webindex/commit/b6d5222b060eea8717a992357cfd1b9e1abb98ce))
* **html:** end an element at its end tag, and a template at its own ([13bbaef](https://github.com/maxgfr/webindex/commit/13bbaefae3f5d5ea21778f1ded7ba84012660e66))
* **html:** read a tag with a stray quote as a browser does ([96cb75e](https://github.com/maxgfr/webindex/commit/96cb75e2b2e14c9a7485a3eaf91ae09845969547))
* **markdown:** keep a no-break space at the edge of a tag ([0560ab5](https://github.com/maxgfr/webindex/commit/0560ab5160ab1aa1cdfa0efcbf849ee9ba8de06e))
* **markdown:** place emphasis markers with both sides known ([968e8fe](https://github.com/maxgfr/webindex/commit/968e8fe5b8271b710ca2334cefb1240975c7cb59))
* **markdown:** write code elements that touch as one span ([bf8ca92](https://github.com/maxgfr/webindex/commit/bf8ca928d29dbaa2d7d5249d17d742b5e73706be))
* **office:** keep the columns a merged .docx cell covers ([24d926a](https://github.com/maxgfr/webindex/commit/24d926ab8c47f06a2fd6168d2fcf3d6e35f73328))
* **pdf:** read Mac Roman text as Mac Roman in the built-in reader ([7c51137](https://github.com/maxgfr/webindex/commit/7c5113706eb0f48865943590fae3e1f850bfbadf))
* **pdf:** refuse the glyph numbers of a subset font as text ([a1ce1ae](https://github.com/maxgfr/webindex/commit/a1ce1aee3377699620862c167f4dd0cdde43d564))
* **pdf:** skip a comment inside an array of strings ([541f2a3](https://github.com/maxgfr/webindex/commit/541f2a391da949bbaa5de4de593b459840dfdb28))
* **rank:** do not merge texts that have no word to hash ([a66e49d](https://github.com/maxgfr/webindex/commit/a66e49daf7ef7946c1e1e9724c189c5dc495b7ac))
* **repo:** do not start over a clone that ran out of time ([c46b92c](https://github.com/maxgfr/webindex/commit/c46b92c4ba2ee447591032ac64ab51a463880aed))
* **robots:** keep only the rules of the groups that can be chosen ([8b579b5](https://github.com/maxgfr/webindex/commit/8b579b5eb4628c80169427834f978d048ccaa32c))
* **robots:** let no other record end a group's user-agent lines ([55693f8](https://github.com/maxgfr/webindex/commit/55693f815c100ee323910770f7f99d772c978790))
* **robots:** match an escaped * or $ in a rule against the character ([ae70f46](https://github.com/maxgfr/webindex/commit/ae70f4680e6468273fb336a21e10707b85a3c211))
* **tables:** end a rowspan with its row group ([06fa073](https://github.com/maxgfr/webindex/commit/06fa073573c396c92ba6d774a5759bc404a11259))
* **text:** close a code fence only on its own kind when looking for a heading ([718dfa1](https://github.com/maxgfr/webindex/commit/718dfa13c8cba8772e6c20ce02a2eb3eae29abb6))
* **text:** keep the matched line in the excerpt chosen for it ([4408a94](https://github.com/maxgfr/webindex/commit/4408a9496fcaa313769d48b893fda60e03f2d32b))
* **text:** never cut a snippet through a character ([9b9af3f](https://github.com/maxgfr/webindex/commit/9b9af3f2850a6561cd55bb5a735cbaa1c0cf2abf))

## [1.43.4](https://github.com/maxgfr/webindex/compare/v1.43.3...v1.43.4) (2026-12-24)


### Bug Fixes

* **repo:** refuse a refresh that would overwrite an untracked file ([debf18d](https://github.com/maxgfr/webindex/commit/debf18dd6d926cbecd6b0b5ff48ad9b8ccf4671c))
* **repo:** refuse a refresh when git cannot say whether the checkout holds work ([aad0bcb](https://github.com/maxgfr/webindex/commit/aad0bcba5d8893cf074539a1f7b3440833fcbec2))
* **repo:** refuse to refresh a checkout that holds work ([e74eac0](https://github.com/maxgfr/webindex/commit/e74eac0499809dd04b0a85dd77cd27df1ac4d7fa))
* **video:** save no frames of a file replaced while they were taken ([0188e00](https://github.com/maxgfr/webindex/commit/0188e007813227d6920e57324acde6a62a5ae049))

## [1.43.3](https://github.com/maxgfr/webindex/compare/v1.43.2...v1.43.3) (2026-12-24)


### Bug Fixes

* **fetch:** keep the paragraph that stands before a page's article ([6333449](https://github.com/maxgfr/webindex/commit/633344985cea8b4e11b137cead2c6adcf9e5221d))
* **video:** drop the frames of a video its file no longer holds ([53f6e4a](https://github.com/maxgfr/webindex/commit/53f6e4a4e6852fffd38407e1729687b78f07c7d1))
* **video:** keep the corpus of another list when no video could be read ([1876783](https://github.com/maxgfr/webindex/commit/187678389a6c7ef0b457fde0cd4aa32166e3a7c9))
* **video:** write no corpus for a list that was cancelled ([b6164df](https://github.com/maxgfr/webindex/commit/b6164dff80993b2923a2a59ae3ad04b33f74f99e))

## [1.43.2](https://github.com/maxgfr/webindex/compare/v1.43.1...v1.43.2) (2026-12-24)


### Bug Fixes

* **cache:** keep apart the pages a host brings from one address's fragment ([b8a0756](https://github.com/maxgfr/webindex/commit/b8a0756022b6c84420065c522b7a8559dea2506d))
* **fetch:** keep the sentence that stands before a page's article ([4758285](https://github.com/maxgfr/webindex/commit/4758285391e9004ab850be36f7db584498a58715))
* **video:** leave alone a .next folder that is not the engine's own ([81395b6](https://github.com/maxgfr/webindex/commit/81395b6e3415b8593ffdc01aab1909febd606d79))

## [1.43.1](https://github.com/maxgfr/webindex/compare/v1.43.0...v1.43.1) (2026-12-23)


### Bug Fixes

* start a page's text at its article, after the share bar ([7ae93a2](https://github.com/maxgfr/webindex/commit/7ae93a24782bf500d35fd28aa351e67660d4e30d))

# [1.43.0](https://github.com/maxgfr/webindex/compare/v1.42.6...v1.43.0) (2026-12-23)


### Bug Fixes

* **browser:** know a sign-in page the browser was led to ([0d488d4](https://github.com/maxgfr/webindex/commit/0d488d4be7e07a7205e16bf72bb26e92c02cfadd))
* **browser:** read a page that replaces its tab while it loads ([9547c3e](https://github.com/maxgfr/webindex/commit/9547c3e0fcc6a86b5197ade36b5d4ca7b16d72bb))
* **browser:** read a picked-up tab that never finishes loading ([1418fdf](https://github.com/maxgfr/webindex/commit/1418fdf1a841efa25b25c5a771427039fc46fff3))
* **cache:** keep a good copy when the page leads to a sign-in, and say again that a text is paid for ([2564f79](https://github.com/maxgfr/webindex/commit/2564f79560727956b96ede1f56b06850d258c12e))
* **cache:** keep a host's article apart from the whole page ([1e8c80d](https://github.com/maxgfr/webindex/commit/1e8c80d96c707c5e0e7caaad4f6b66f5c6f188e8))
* **cache:** keep apart the pages a browser draws from one address's fragment ([46c0ade](https://github.com/maxgfr/webindex/commit/46c0ade91ef14dfcabdded27ff82cd8e89d087a8))
* **cache:** never replace a whole page by a text of unknown extent ([715de05](https://github.com/maxgfr/webindex/commit/715de05d8b88b564474557bb0706366cab9232d2))
* **cite:** decide each raised dot on what stands beside it ([d5aabe4](https://github.com/maxgfr/webindex/commit/d5aabe4ae9f2ebc30a29b0468754d835d58145d5))
* **cite:** do not read a decimal in a product of three factors ([4407ef1](https://github.com/maxgfr/webindex/commit/4407ef1e3b1b3531c6282747a0acbcc68e14e53d))
* **cite:** read a long run of dot groups once ([10bef79](https://github.com/maxgfr/webindex/commit/10bef79dcb04aa396eb239dac17f1a2bc173e0e5))
* **cite:** read a raised dot as a decimal point only where it can be one ([d58d349](https://github.com/maxgfr/webindex/commit/d58d3496f8ab23a1f5d690ba1ad701b61bc6dc3d))
* **cite:** read every figure of a claim, whatever its digits and separators ([b3b3b9a](https://github.com/maxgfr/webindex/commit/b3b3b9ac4a094acca632c64f196bd143d8b7948d))
* **cite:** read no decimal in an operand of a stated calculation ([97056b6](https://github.com/maxgfr/webindex/commit/97056b6b2faae82ed985f39d344495bef05dd2b1))
* **cite:** read raised and bare decimal points, and keep two cells apart ([fd2cd8d](https://github.com/maxgfr/webindex/commit/fd2cd8d5ac21e322217e10e57a610c77987bdfa4))
* **cite:** stop samples and source listings from grounding a claim ([0ffbdd9](https://github.com/maxgfr/webindex/commit/0ffbdd90c53e8f940d5eeb181e4155654c938635))
* **exec:** fail on an output too long to hold instead of cutting it ([e23d5be](https://github.com/maxgfr/webindex/commit/e23d5bed843efe0879c80e671eac0e2af19e4d67))
* **extract:** add no space where a hidden inline element stood ([df99413](https://github.com/maxgfr/webindex/commit/df994137b11660cb1f9ea2ec01a970f6f55fa65d))
* **extract:** do not take a page's replies for its story ([ece107d](https://github.com/maxgfr/webindex/commit/ece107dfde9e7bca46f949af18ead578b323a2b4))
* **extract:** do not take one section for the whole page ([fb8c333](https://github.com/maxgfr/webindex/commit/fb8c333b64e484b95a87aa0c5d809982c4e7f0e1))
* **extract:** drop text written in tag characters whichever reader brought it ([4d0bb26](https://github.com/maxgfr/webindex/commit/4d0bb263b39fa44176e97907829a40a2c7fb1b19))
* **extract:** keep a page made of parts shown one at a time ([e3c70e8](https://github.com/maxgfr/webindex/commit/e3c70e8de140aca5787c2f8d1ab7b90f35d7b6d4))
* **extract:** keep hidden text a reader can open, and count what is left out ([7ea8b46](https://github.com/maxgfr/webindex/commit/7ea8b46c3000a16626c9391edb32931f4d01f7f1))
* **extract:** leave copy buttons and wiki edit links out of the text ([1248dbe](https://github.com/maxgfr/webindex/commit/1248dbe22a65f4fbdca14fec6db39c2be099583e))
* **extract:** leave out the text a page does not show ([0154226](https://github.com/maxgfr/webindex/commit/0154226a41d0533ff2e5420d2558096045b2a650))
* **extract:** look for the end of a code block once, not once per button ([dd89053](https://github.com/maxgfr/webindex/commit/dd890536c962be19d3116694a9b26586df185f82))
* **fetch:** do not take a long article for a sign-in page ([b769541](https://github.com/maxgfr/webindex/commit/b769541b211660d6ec6b67a63cc3e9858cd164d1))
* **fetch:** give Wikimedia the tool's own name ([bba122b](https://github.com/maxgfr/webindex/commit/bba122b56e6310569dceb83462c18916962b67d4))
* **fetch:** read a hostile page's scripts once, and refuse a host's text that is not the page's ([c29c466](https://github.com/maxgfr/webindex/commit/c29c4667a755e5e5d91fa1a5ed38ad96536f706c))
* **fetch:** refuse a sign-in page a host brings for another, and say when its text is paid for ([eeae0aa](https://github.com/maxgfr/webindex/commit/eeae0aad0be8d124598e2ffbc38d80a6385a28c4))
* **fetch:** report a human check only the browser was shown ([daef7ff](https://github.com/maxgfr/webindex/commit/daef7ff284b6d533bcf5aaeefdaaab0f9db8bccc))
* **fetch:** say when a page holds no text, or declares it is paid for ([29d4c1f](https://github.com/maxgfr/webindex/commit/29d4c1fb30d5bbed5476909f7065498028c0945f))
* **fetch:** see a human check on the address of a PDF or a document ([0233ea2](https://github.com/maxgfr/webindex/commit/0233ea22146c89cece40fb4e23561c329f82aeb8))
* **forge:** do not report an unreadable answer as an empty list ([03ea7b7](https://github.com/maxgfr/webindex/commit/03ea7b79270efb767b3da20b13979c18581a1460))
* **forge:** say when GitHub returned only part of a search ([b5d9ba0](https://github.com/maxgfr/webindex/commit/b5d9ba084a01fe110266204cc11594209c0d4ffd))
* **host-page:** refuse a sign-in page, an error or a refusal as the page ([871e7f3](https://github.com/maxgfr/webindex/commit/871e7f3792b4565ad5b27517702ecb651042dbc1))
* **human-check:** keep a short page that only mentions a check ([0cc2a80](https://github.com/maxgfr/webindex/commit/0cc2a80053b5a866b574826ad9a1ed50f0c800f3))
* **obstacle:** call no page dead behind a check, nor an article a sign-in page ([49eca6f](https://github.com/maxgfr/webindex/commit/49eca6f9aa2decbfd764cf9b82377585790347c7))
* **offline:** forget what npx could not find once offline mode is left ([59f64af](https://github.com/maxgfr/webindex/commit/59f64afa46bbc9f65ddcb2e570a266ca08ddbdb5))
* **offline:** honour offline mode in every HTTP client, not only the cache ([0031955](https://github.com/maxgfr/webindex/commit/00319557fcd9be61dfe060f6abf8b310f9fc3eb8))
* **offline:** start no command and no local service that would reach the network ([3da8d54](https://github.com/maxgfr/webindex/commit/3da8d54a89049fe4b465606e9df63550063116fb))
* **offline:** start no other agent, browser, probe or container ([578a70c](https://github.com/maxgfr/webindex/commit/578a70ce7669e9fa8fc6099f70aac548d6ea3bfa))
* **orchestrate:** keep the worklist out of a printed phase listing ([b3f90d5](https://github.com/maxgfr/webindex/commit/b3f90d5d4a955e2bb22cae5158eeb586542cd875))
* **rank:** find the word beside a one-letter term in one read ([fed3ac2](https://github.com/maxgfr/webindex/commit/fed3ac247a17116f8c795320cda207b6a79cd74c))
* **rank:** keep the letter in vitamin D ([bfb91e9](https://github.com/maxgfr/webindex/commit/bfb91e9ddb81ad1922e11856a5eff9bd26f0bf59))
* **redact:** keep a signed address out of a page's output and cache entry ([1df6eeb](https://github.com/maxgfr/webindex/commit/1df6eeb0823c27464320cd61e8771f88ce50dbca))
* **redact:** keep what chooses a page under the name of a signature ([35e805d](https://github.com/maxgfr/webindex/commit/35e805d79adbeefbf6163064c90c67f495dbb4f4))
* **redact:** look into an address within the address, relative or not ([73a207b](https://github.com/maxgfr/webindex/commit/73a207b53869a8624c15017cff2cedb2793e6fe5))
* **repo:** keep a clone URL's login out of git's arguments and config ([cb0edb9](https://github.com/maxgfr/webindex/commit/cb0edb928d1a9cd410b03d976ee8cc772a8a5a55))
* **repo:** keep the partial-clone filter until the blobs are fetched ([aa58806](https://github.com/maxgfr/webindex/commit/aa58806f7464e671bb19ad96c6f2909f2f37ceaf))
* **repo:** leave the settings of somebody's own repository as they are ([cd140f2](https://github.com/maxgfr/webindex/commit/cd140f262146d90702b6d53a448da850d295d66a))
* **repo:** rename a clone that lost its .git instead of deleting it ([63df380](https://github.com/maxgfr/webindex/commit/63df38075f2824401e619c034e51495743bb2c6e))
* **repo:** say a repository was not found instead of a failed sign-in prompt ([68ea8c8](https://github.com/maxgfr/webindex/commit/68ea8c8e3c5a80595a5e3ac94a955c6aee318792))
* **search:** do not report a failed engine as an empty result ([2a88f8c](https://github.com/maxgfr/webindex/commit/2a88f8c7b18beda5f9ac2aa1f933e694a1b7dd77))
* **skillkit:** read every export statement that ends an engine's declarations ([bdebb6b](https://github.com/maxgfr/webindex/commit/bdebb6b7e066306db0090f2d8af0e92c8ab6c145))
* **stack:** say when the Docker Compose plugin is missing ([0d3aa15](https://github.com/maxgfr/webindex/commit/0d3aa15fc65f6d85db0a25b1a3ad40a3c5ddb10c))
* **video:** answer with the transcript of the reading that was chosen ([04d3be5](https://github.com/maxgfr/webindex/commit/04d3be5df805e65888396bc6d6be345a4641e64c))
* **video:** download neither whisper nor its model under offline mode ([cd15bfb](https://github.com/maxgfr/webindex/commit/cd15bfb0cb8dcec83ff92455f6d7de375bf59664))
* **video:** find the subtitles a site has, and say which are automatic ([6d5b8c9](https://github.com/maxgfr/webindex/commit/6d5b8c95dfa2c0dd49e52b55ddbb535b088597ac))
* **video:** give a video no subtitles of another one ([fbc6354](https://github.com/maxgfr/webindex/commit/fbc6354b1f5e15113fe2ae65c33527c1679039b6))
* **video:** keep a signed link's secret out of runs, reasons and arguments ([87c3c54](https://github.com/maxgfr/webindex/commit/87c3c54167955c46b9571ea5e0e7c18ec9a54582))
* **video:** name the run of a listed video that could not be read ([9136b30](https://github.com/maxgfr/webindex/commit/9136b304107a4a9a13556f52181e8db94a489cc1))
* **video:** name the site that refused, and keep titles on one line ([3695786](https://github.com/maxgfr/webindex/commit/3695786e146c2b6ea62890f80f24503866e08d7b))
* **video:** never take one video for another whose address differs by a masked part ([548af69](https://github.com/maxgfr/webindex/commit/548af699b773f781b80117437e9a15277c54d041))
* **video:** put a new set of frames in place whole ([89eef95](https://github.com/maxgfr/webindex/commit/89eef95bb854c7d5ee7b2a5c99d1a3ae8553b218))
* **video:** read one run's segments to find one run ([2d3f31c](https://github.com/maxgfr/webindex/commit/2d3f31c85d4828b099a39e846ee61cfe15f496be))
* **video:** replace a run whole, whoever is killed or writes at the same time ([8e87028](https://github.com/maxgfr/webindex/commit/8e870285d8c694877eb81fd3fb2c1c1743557b12))
* **video:** replace a run without moving its folder ([e3061e8](https://github.com/maxgfr/webindex/commit/e3061e858a1d1ccd6bd55ed08632031597ae42e5))
* **video:** replace only the frames an earlier extraction wrote ([a0d60bd](https://github.com/maxgfr/webindex/commit/a0d60bdb62d73be62f6bb0f9aab26f0ddaab8a98))
* **video:** run nothing on a local file when its rungs are off ([2056306](https://github.com/maxgfr/webindex/commit/2056306ba3bacc78f5ed48a7c0a996817e408758))
* **video:** run whisper on a Python its wheels exist for ([f4841f6](https://github.com/maxgfr/webindex/commit/f4841f6cc7f2ff594fce7c9e4116d17272899220))
* **video:** say when a refresh failed and what is served is older ([849278f](https://github.com/maxgfr/webindex/commit/849278f30ab00f3c3aeeaee2856757eafbb83804))


### Features

* **fetch:** report a human check as such, and accept the host's text for the page ([855c74a](https://github.com/maxgfr/webindex/commit/855c74a0a5a2ff7e21c89d79e7dd7a274f1c10ca))
* **fetch:** say in one field why a page was not read ([2ff3a23](https://github.com/maxgfr/webindex/commit/2ff3a23b213824bc499b1be3e7da20d0f72b5664))
* **run:** claim a run's folder, so two runs of one second get one each ([eb1772b](https://github.com/maxgfr/webindex/commit/eb1772b13b1aec4b86b880763e02c5a214485951))


### Performance Improvements

* **extract:** find roles and measure text without copying the page ([e3039dc](https://github.com/maxgfr/webindex/commit/e3039dc6580bc4926ceb8c2a22e3625b335409cc))
* **extract:** look for hidden text without reading every tag's attributes ([56c280a](https://github.com/maxgfr/webindex/commit/56c280a9c75d0489086e5725793c7b9e3b7f5fc2))
* **rank:** compare a pool's pages through the words they share ([71e0374](https://github.com/maxgfr/webindex/commit/71e037476fea80b73b5a4bcf7eec17b6cff2d54b))
* **rank:** split words with a scan instead of a Unicode pattern ([f4f5337](https://github.com/maxgfr/webindex/commit/f4f5337c4b3b4eb0f3863a6a8064ffa619da8938))

## [1.42.6](https://github.com/maxgfr/webindex/compare/v1.42.5...v1.42.6) (2026-12-22)


### Bug Fixes

* **browser:** do not ask for a keychain that this HOME does not have ([6d02bfb](https://github.com/maxgfr/webindex/commit/6d02bfbb59b634d673c9de27fb4d227019e074cd))

## [1.42.5](https://github.com/maxgfr/webindex/compare/v1.42.4...v1.42.5) (2026-12-21)


### Bug Fixes

* **firecrawl:** update Firecrawl image to 2.11.984 ([#70](https://github.com/maxgfr/webindex/issues/70)) ([8d4b23b](https://github.com/maxgfr/webindex/commit/8d4b23b6d3db0c6f2ccf1028914dc8944b3ab97a))

## [1.42.4](https://github.com/maxgfr/webindex/compare/v1.42.3...v1.42.4) (2026-12-14)


### Bug Fixes

* **firecrawl:** update Firecrawl image to 2.11.952 ([#69](https://github.com/maxgfr/webindex/issues/69)) ([eb6c11c](https://github.com/maxgfr/webindex/commit/eb6c11c1ed9e9a8bfdf06a9413bf215ae2fd1d2b))

## [1.42.3](https://github.com/maxgfr/webindex/compare/v1.42.2...v1.42.3) (2026-12-07)


### Bug Fixes

* **firecrawl:** update Firecrawl image to 2.11.900 ([#68](https://github.com/maxgfr/webindex/issues/68)) ([b94ad45](https://github.com/maxgfr/webindex/commit/b94ad45c98f558169264c04431288162099e1da1))

## [1.42.2](https://github.com/maxgfr/webindex/compare/v1.42.1...v1.42.2) (2026-12-03)


### Bug Fixes

* **firecrawl:** update Firecrawl image to 2.11.892 ([#67](https://github.com/maxgfr/webindex/issues/67)) ([f1c6128](https://github.com/maxgfr/webindex/commit/f1c612861988038fef132a2c2ee50869cf7c0b37))

## [1.42.1](https://github.com/maxgfr/webindex/compare/v1.42.0...v1.42.1) (2026-12-03)


### Bug Fixes

* **firecrawl:** scrape Firecrawl 2.11, which refuses maxAge, and keep SearXNG from taking over its settings directory ([d5d88bb](https://github.com/maxgfr/webindex/commit/d5d88bbf784fbb1aef730926f2eca63b09e43b36))

# [1.42.0](https://github.com/maxgfr/webindex/compare/v1.41.1...v1.42.0) (2026-12-03)


### Features

* **firecrawl:** keep Firecrawl current — validated pins, machine-side update and restart, and auto-merged CI update PRs ([f6e941d](https://github.com/maxgfr/webindex/commit/f6e941de7e5cda66a44a368f25fea538551d98c1))

## [1.41.1](https://github.com/maxgfr/webindex/compare/v1.41.0...v1.41.1) (2026-12-03)


### Bug Fixes

* **fetch:** use Firecrawl Local only to rescue a page the built-in reader could not read ([5649728](https://github.com/maxgfr/webindex/commit/5649728e7628ee9fc4a13c783052e90dcc5b9a65))

# [1.41.0](https://github.com/maxgfr/webindex/compare/v1.40.1...v1.41.0) (2026-12-03)


### Features

* **firecrawl:** start Firecrawl Local on first use and hand it crawls only when faster ([c816683](https://github.com/maxgfr/webindex/commit/c816683c52ed84aecfcc04f4df46bbb6f36fa5a2))

## [1.40.1](https://github.com/maxgfr/webindex/compare/v1.40.0...v1.40.1) (2026-12-03)


### Bug Fixes

* **stack:** keep the Firecrawl Local up message true for every engine consumer ([9477717](https://github.com/maxgfr/webindex/commit/94777179724e4999461c9f63fa5faf9db5f4614a))

# [1.40.0](https://github.com/maxgfr/webindex/compare/v1.39.1...v1.40.0) (2026-12-03)


### Features

* **firecrawl:** hand crawls to Firecrawl Local and run it as the light backend ([e2207f0](https://github.com/maxgfr/webindex/commit/e2207f005fdd5927545010694f620b0b96fa8964))

## [1.39.1](https://github.com/maxgfr/webindex/compare/v1.39.0...v1.39.1) (2026-12-02)


### Bug Fixes

* **forge:** send a token to an apiBase only on a host it is for ([#65](https://github.com/maxgfr/webindex/issues/65)) ([e3378f2](https://github.com/maxgfr/webindex/commit/e3378f2c95c9d8f8dae9ba83f16e8861b10d8f10))

# [1.39.0](https://github.com/maxgfr/webindex/compare/v1.38.0...v1.39.0) (2026-12-01)


### Features

* **video:** share stamp parsing and local-file runs with the skills ([#64](https://github.com/maxgfr/webindex/issues/64)) ([6120bb3](https://github.com/maxgfr/webindex/commit/6120bb3acd1ed24a7c8ed7e6616c41b2a577f33a))

# [1.38.0](https://github.com/maxgfr/webindex/compare/v1.37.3...v1.38.0) (2026-11-30)


### Features

* **harness:** read walled pages through other agent CLIs (--harnesses) ([#62](https://github.com/maxgfr/webindex/issues/62)) ([55f28e7](https://github.com/maxgfr/webindex/commit/55f28e7c5df4eef6ee3c6d3bc4e25d16ba44bfc0))

## [1.37.3](https://github.com/maxgfr/webindex/compare/v1.37.2...v1.37.3) (2026-11-27)


### Bug Fixes

* **skill:** fail skill check when repin cannot dispatch its workflows ([#60](https://github.com/maxgfr/webindex/issues/60)) ([f202e6b](https://github.com/maxgfr/webindex/commit/f202e6b534f4dfc59aeb3b2b89746105f001d30c))

## [1.37.2](https://github.com/maxgfr/webindex/compare/v1.37.1...v1.37.2) (2026-11-11)


### Bug Fixes

* **browser:** close over MCP without waiting for the server's own lock ([cdadcf3](https://github.com/maxgfr/webindex/commit/cdadcf323b56433d15833df40c9e8fa5ef83c324))
* **browser:** judge a captured body by its decoded size ([f0b9c0c](https://github.com/maxgfr/webindex/commit/f0b9c0cbef1098e4b4f258e9008299b6f7ddfc54))
* **browser:** keep a login's secrets out of the network capture log ([febfb4d](https://github.com/maxgfr/webindex/commit/febfb4d47caf23a881a9742dfb3bb2aed18dc4d2))
* **browser:** let a running command finish before `browser close` ([dca51ce](https://github.com/maxgfr/webindex/commit/dca51ceb094afed6fd1124f8f3a6ab574d817abf))
* **browser:** probe the MCP server's session through the browser, never past an open dialog ([577d6e9](https://github.com/maxgfr/webindex/commit/577d6e942db79885fa043e6327deb555f860479e))
* **browser:** redact a capture by key word, whole values, in linear time ([0010970](https://github.com/maxgfr/webindex/commit/001097019963333ae390e08d9a417de2f77b3d39))
* **browser:** reopen the MCP server's session when its tab is gone or another command moved it ([db9f3da](https://github.com/maxgfr/webindex/commit/db9f3dacc79668fbe3c0aa0816d4d5223d6642c3))
* **browser:** resolve `open "#part"` against the page it belongs to ([0f437a3](https://github.com/maxgfr/webindex/commit/0f437a3101c7c4397bbdbbae2fe61f903311d0df))
* **browser:** stop a /regex/ URL wait that backtracks without end ([ee86a96](https://github.com/maxgfr/webindex/commit/ee86a96ad2ead2c346de2d94c0e3c993b2abf850))
* **cache:** serve no body but the one its metadata was written with ([26190bc](https://github.com/maxgfr/webindex/commit/26190bc3cec19cc818a4dd27e5dc36a32c9b058a))
* **cite:** read "2019 150" as two figures, not one ([ac4a1e5](https://github.com/maxgfr/webindex/commit/ac4a1e5e5ebaba2e4229da12147dda135a590cb0))
* **cite:** read the figure after a year through its own groups ([049267a](https://github.com/maxgfr/webindex/commit/049267a8ee07c45f0f5da8edf9a03fc51c43fc69))
* **cli:** exit 2, not 1, when an argument is not an http(s) URL ([303d723](https://github.com/maxgfr/webindex/commit/303d723bcc270cd464e02b87f79906923a0eeb5b))
* **crawl:** read a video link as a page, not through the transcript ladder ([5bea726](https://github.com/maxgfr/webindex/commit/5bea7265d08d0d1e1aadb4b8407b39c9eca2b28e))
* **embed:** let the answer to a large batch through ([39c2c1f](https://github.com/maxgfr/webindex/commit/39c2c1f63b4309b5660f9bdf7c083c90293a883e))
* **fetch:** keep a credential on its origin when a request is redirected ([f57a78f](https://github.com/maxgfr/webindex/commit/f57a78ff3b96562b1e8c872422cfff519926093f))
* **fetch:** treat the usual API-key headers as credentials across a redirect ([a13008f](https://github.com/maxgfr/webindex/commit/a13008f6930e670e5185582bf16437e2ca09edea))
* **forge:** ask a plain-http forge on its own port over http ([0ab8709](https://github.com/maxgfr/webindex/commit/0ab87094ce7900be2cfe8421c6fd43adc3bb6b9e))
* **mcp:** give the browser tools none of the server's tool slots ([d603f00](https://github.com/maxgfr/webindex/commit/d603f000ea82b899a45210ec5ace0ac00c720d06))
* **mcp:** serve no web page over HTTP when the browser tools are on ([b1c1d8c](https://github.com/maxgfr/webindex/commit/b1c1d8c303ca31546e201a5b9d163324046d3f6e))
* **pdf:** pass nothing through cmd.exe that it would rewrite ([4427967](https://github.com/maxgfr/webindex/commit/44279675fe882d468fdb255ff58d6f7962259762))
* **rank:** score a stem once, however many of its forms the question holds ([a054224](https://github.com/maxgfr/webindex/commit/a0542242ef1d9678220e4d1648409484cf02159a))
* **repo:** keep the port of an http(s) remote ([0be8d5a](https://github.com/maxgfr/webindex/commit/0be8d5a4788c622ad4e4ee384ae596e4a93a33e1))
* **video:** give the whisper budget back when no transcription ran ([75fd575](https://github.com/maxgfr/webindex/commit/75fd5754aabdd6c8ba8c25110f898171a58b3984))
* **video:** keep the default video directory private ([0100bf5](https://github.com/maxgfr/webindex/commit/0100bf550961562c56769e47cfe3588233ed3551))
* **video:** label a passage with its chapter whatever order the chapters come in ([504ea6e](https://github.com/maxgfr/webindex/commit/504ea6eb2fddd7bb52945c65499726847f08791a))
* **video:** make private a directory an earlier release left group-writable ([5a06643](https://github.com/maxgfr/webindex/commit/5a06643c2ff3e2104386e08b36fdf52ac5726145))


### Performance Improvements

* **crawl:** forget the hosts whose politeness slot has passed ([83e88a8](https://github.com/maxgfr/webindex/commit/83e88a8893257367073ecf6055d9ad8a7cc0f67c))

## [1.37.1](https://github.com/maxgfr/webindex/compare/v1.37.0...v1.37.1) (2026-11-10)


### Bug Fixes

* **browser:** find a bare BROWSER_BIN on a Windows PATH ([aa2d761](https://github.com/maxgfr/webindex/commit/aa2d761f04c262ec63010b60dfef6213c5f24d31))
* **browser:** read a control's whole label, and through characters not shown ([0ef5148](https://github.com/maxgfr/webindex/commit/0ef5148316b66ff210caaf07762ebc1cf30ec7d1))
* **browser:** snapshot a container with hundreds of thousands of children ([40bfd59](https://github.com/maxgfr/webindex/commit/40bfd59b91cdb3c2bd9893544a534190a0e374c7))
* **cli:** print the whole result to a pipe before a failing exit ([2c27284](https://github.com/maxgfr/webindex/commit/2c272842a01773a065b3d38a8c62ea533e6f2687))
* **doc:** read an OpenDocument file with a negative count ([c75f127](https://github.com/maxgfr/webindex/commit/c75f1271793208a1b454a01f51b3f2c282686505))
* **feed:** keep only http(s) locations from an XML sitemap ([8dd4cd4](https://github.com/maxgfr/webindex/commit/8dd4cd44019e6f3aba90e850c006d3a6c3efd2fc))
* **fetch:** do not render a document refused for its size in the browser ([3260f77](https://github.com/maxgfr/webindex/commit/3260f77b530c42fc2a890e9d06862c9b3853c019))
* **fetch:** keep the challenge when the retry under the other UA gets no answer ([d8c7533](https://github.com/maxgfr/webindex/commit/d8c753396efd7d970e3d7472c2c2e93d68921c7a))
* **fetch:** treat a throwing authorizeUrl on a video URL as a refusal ([0c797f0](https://github.com/maxgfr/webindex/commit/0c797f0e367a89e68b058ef42f2c45dff41d0a93))
* **mcp:** accept a video directory whose name begins with two dots ([a30ed13](https://github.com/maxgfr/webindex/commit/a30ed134515df429f9c2ac228ec1cdf9c03dd3f5))
* **mcp:** cap the budgets a client may ask a tool for ([5493de1](https://github.com/maxgfr/webindex/commit/5493de19a81ce8571645aa1b928504cac9007540))
* **orchestrate:** emit only identifiers as constants, and comments on one line ([b7ac6d0](https://github.com/maxgfr/webindex/commit/b7ac6d0b0fcec47be5351717f454b447e2db5201))
* **rank:** break ties in fuse and the video search in code-unit order ([0b42b20](https://github.com/maxgfr/webindex/commit/0b42b20f53456e3771d661840e7dcb16d43f0778))
* **rank:** index a document whose title or headings are very long ([cd70ae3](https://github.com/maxgfr/webindex/commit/cd70ae361f4e4bbe9c1ba9f919a61151d682cc65))
* **repo:** keep a clone URL's credential out of clone and refresh errors ([2a04f3f](https://github.com/maxgfr/webindex/commit/2a04f3f69386741871ad6a9cba58ff24624890e2))
* **repo:** keep the default clone cache private, and a slug to one name ([8496385](https://github.com/maxgfr/webindex/commit/8496385776c1b89b5b0a875a31e1796ec1cd5ce2))
* **search:** send the request when pages or limit is not a number ([5a37661](https://github.com/maxgfr/webindex/commit/5a37661b607530536015aec0639f18ffac3173f2))
* **skill:** never overwrite an existing file when scaffolding ([42e4439](https://github.com/maxgfr/webindex/commit/42e44390efc219988578a5cd8781afe201a597b7))
* **skill:** walk a source tree that holds a dangling or looping link ([379f4d2](https://github.com/maxgfr/webindex/commit/379f4d256236cebb03910b9ab94a56f18be2399a))
* **text:** bound the keyword a matcher is built from ([d605b3b](https://github.com/maxgfr/webindex/commit/d605b3b41ad4d49b603e4d7e08021d8d2cd1b65e))
* **video:** read a blank --out as none, not as the current directory ([350ef6c](https://github.com/maxgfr/webindex/commit/350ef6cde97dcf1972de6b9fd54d27ff19d4fea1))


### Performance Improvements

* **browser:** look a snapshot's refs up in a map, not by scanning the table ([68a5372](https://github.com/maxgfr/webindex/commit/68a5372542137fe1c5c575aa78f1dce8401bdcc8))
* **search:** read only the first 4 KiB of an availability probe's answer ([4dd9558](https://github.com/maxgfr/webindex/commit/4dd955826d950a71e191d5fa9723a53aa39bedb6))

# [1.37.0](https://github.com/maxgfr/webindex/compare/v1.36.2...v1.37.0) (2026-10-30)


### Features

* **human:** ask the person before a handoff brings the browser forward ([#58](https://github.com/maxgfr/webindex/issues/58)) ([9ad848a](https://github.com/maxgfr/webindex/commit/9ad848acd3497880529e1dddaf1fd51e41d2e939))

## [1.36.2](https://github.com/maxgfr/webindex/compare/v1.36.1...v1.36.2) (2026-10-30)


### Bug Fixes

* **browser:** read out of the way, and bring a page forward only for the human ([#56](https://github.com/maxgfr/webindex/issues/56)) ([a9af004](https://github.com/maxgfr/webindex/commit/a9af004b62a7fd49c37d4c4e25090685ccf4b969))

## [1.36.1](https://github.com/maxgfr/webindex/compare/v1.36.0...v1.36.1) (2026-10-29)


### Bug Fixes

* **walls:** treat anti-bot challenge pages and challenge redirects as walls ([50e5643](https://github.com/maxgfr/webindex/commit/50e56434e5cd738bff2338f281c466ce29723ee7))

# [1.36.0](https://github.com/maxgfr/webindex/compare/v1.35.0...v1.36.0) (2026-10-26)


### Features

* wall detector, term coverage and result fusion in the engine ([#54](https://github.com/maxgfr/webindex/issues/54)) ([219ad11](https://github.com/maxgfr/webindex/commit/219ad1149a07ef0f7b09e75e04aaa3546d236906))

# [1.35.0](https://github.com/maxgfr/webindex/compare/v1.34.3...v1.35.0) (2026-10-26)


### Features

* **browser:** hand a walled page to the human with fetch --human ([#52](https://github.com/maxgfr/webindex/issues/52)) ([b906b54](https://github.com/maxgfr/webindex/commit/b906b540b8a9bbb49d536269deabad78d65a84e8))

## [1.34.3](https://github.com/maxgfr/webindex/compare/v1.34.2...v1.34.3) (2026-10-26)


### Bug Fixes

* **rank:** match -ing, -er and -ed forms of long words in BM25 ([e21c124](https://github.com/maxgfr/webindex/commit/e21c124c248d127320cfe10a6c7f14614fdfccd9))

## [1.34.2](https://github.com/maxgfr/webindex/compare/v1.34.1...v1.34.2) (2026-10-24)


### Bug Fixes

* **rank:** no subterms for a stylised word with a one-letter case piece ([241aca9](https://github.com/maxgfr/webindex/commit/241aca987676c836e692115c0c3b575616db7f7b))

## [1.34.1](https://github.com/maxgfr/webindex/compare/v1.34.0...v1.34.1) (2026-10-20)


### Bug Fixes

* **skillkit:** read the engine surface from the final export block only ([#46](https://github.com/maxgfr/webindex/issues/46)) ([043b3a3](https://github.com/maxgfr/webindex/commit/043b3a36dda0b840d903317cb495ee7c6dfce3a8))

# [1.34.0](https://github.com/maxgfr/webindex/compare/v1.33.2...v1.34.0) (2026-10-20)


### Features

* make orchestration and MCP hints agent-neutral ([#44](https://github.com/maxgfr/webindex/issues/44)) ([a2d6ea3](https://github.com/maxgfr/webindex/commit/a2d6ea38ce52ec5eeeac144d753144a89cd1e9b4))

## [1.33.2](https://github.com/maxgfr/webindex/compare/v1.33.1...v1.33.2) (2026-10-12)


### Bug Fixes

* **browser:** read a page that is still loading, close waits for the browser to exit ([4348e2e](https://github.com/maxgfr/webindex/commit/4348e2ebebbdaeddce3f0c100d97fd4473febd43))
* **extract:** focused snippets that hold the answer, paragraphs read whole ([7d044ff](https://github.com/maxgfr/webindex/commit/7d044ffd7886b88acabca92bc90631acb557347d))

## [1.33.1](https://github.com/maxgfr/webindex/compare/v1.33.0...v1.33.1) (2026-10-12)


### Bug Fixes

* **cli:** flags belong to their command, registry prefixes, stdin from a late writer ([aac4a79](https://github.com/maxgfr/webindex/commit/aac4a79cbce0a99cf3e5dc3830be1e229e907ba8))
* **extract:** find language selectors in linear time on hostile markup ([c6a469b](https://github.com/maxgfr/webindex/commit/c6a469b795af6281c99184b535d24bb6ae11e657))
* **extract:** what real pages showed — language selectors, run-together links, GitHub blob pages, blank lines ([b767db0](https://github.com/maxgfr/webindex/commit/b767db06343af3f36ac79234417f9bbe08e86db9))
* hostile input, huge timeouts, shared temp dirs and other audit findings ([6879c72](https://github.com/maxgfr/webindex/commit/6879c72493b595d2d37e38c2d2dbffe1afdd07b5))
* **mcp:** answer a null id, bound concurrent tool calls over HTTP ([374c89b](https://github.com/maxgfr/webindex/commit/374c89b60e78662c641d97bddce8392205acdeec))
* **stack:** publish the stack's ports on loopback only ([0382eee](https://github.com/maxgfr/webindex/commit/0382eeece2380845a4c038bce21ea403a93fd88d))


### Performance Improvements

* **browser:** join a CDP frame's chunks once, not on every chunk ([238f27d](https://github.com/maxgfr/webindex/commit/238f27ddacf5392ac84137986ff68ba508fd18af))

# [1.33.0](https://github.com/maxgfr/webindex/compare/v1.32.0...v1.33.0) (2026-10-08)


### Features

* **skill:** let the agent invoke webindex on request ([5ce52ff](https://github.com/maxgfr/webindex/commit/5ce52ffc3315729235616f5a3140edece1bd2fbf))

# [1.32.0](https://github.com/maxgfr/webindex/compare/v1.31.0...v1.32.0) (2026-10-02)


### Bug Fixes

* **browser:** open only http(s) URLs; safer covered-link hint and link urls ([0207013](https://github.com/maxgfr/webindex/commit/020701380eade69cf7a1435c230ea14d23c29c1c))


### Features

* **browser:** link urls in interactive snapshots, covered-link hint, readable wait timeouts ([90defbe](https://github.com/maxgfr/webindex/commit/90defbeaf797dbccf7a5d08468939ead815a3042))

# [1.31.0](https://github.com/maxgfr/webindex/compare/v1.30.0...v1.31.0) (2026-10-02)


### Bug Fixes

* **cli:** keep the exit code a result set when the reader closes the pipe early ([adea5c1](https://github.com/maxgfr/webindex/commit/adea5c1b5c934c15a3699d833756bb1f7dee391d))
* **cli:** set the exit code after printing a result instead of exiting, so a pipe gets all of it ([0968f4a](https://github.com/maxgfr/webindex/commit/0968f4a5f77c5fde9534624567c29b8db372a11b))


### Features

* **browser:** exit 3 on a blocking challenge, browser text, scoped action snapshots, hints on unclear fields ([6be02f6](https://github.com/maxgfr/webindex/commit/6be02f6d32e3aa1dff5ceb64344a16a68ef93f3c))

# [1.30.0](https://github.com/maxgfr/webindex/compare/v1.29.3...v1.30.0) (2026-10-02)


### Bug Fixes

* **browser:** review fixes for container refs, selectors and bare overlays ([b0c9c10](https://github.com/maxgfr/webindex/commit/b0c9c106f98dd4989cbf75250c4449e899b8a55d))


### Features

* **browser:** container refs, --selector, bare overlays, value echo ([059ec00](https://github.com/maxgfr/webindex/commit/059ec00d686235b3a153228c34305a63ede0363a))

## [1.29.3](https://github.com/maxgfr/webindex/compare/v1.29.2...v1.29.3) (2026-10-02)


### Bug Fixes

* **extract:** prefer the prose under the <h1> over rows of link cards ([f75e6cd](https://github.com/maxgfr/webindex/commit/f75e6cdba10fbe3036c67d73806ce27a0ddc153a))

## [1.29.2](https://github.com/maxgfr/webindex/compare/v1.29.1...v1.29.2) (2026-10-02)


### Bug Fixes

* **extract:** keep a space between adjacent links, and only links ([6a44aa1](https://github.com/maxgfr/webindex/commit/6a44aa13b9ff6abd77727e0380dc0cb575c358a1))

## [1.29.1](https://github.com/maxgfr/webindex/compare/v1.29.0...v1.29.1) (2026-10-02)


### Bug Fixes

* **extract:** add no space between inline elements set back to back ([85db066](https://github.com/maxgfr/webindex/commit/85db066a0837497ea169680eda9a50816cb78c4a))

# [1.29.0](https://github.com/maxgfr/webindex/compare/v1.28.0...v1.29.0) (2026-10-02)


### Features

* **browser:** closeBrowserReads closes the browser this process's reads launched ([c871b33](https://github.com/maxgfr/webindex/commit/c871b339d7eb35d7d52a69ab8fd34edf36a31e42))

# [1.28.0](https://github.com/maxgfr/webindex/compare/v1.27.1...v1.28.0) (2026-10-02)


### Bug Fixes

* **browser:** launch the browser kind named or none, and key browser reads apart ([e32d372](https://github.com/maxgfr/webindex/commit/e32d372ecd695322d95cd902ae46cd1a8b50b830))
* **browser:** take a dialog for an overlay only when it is out of the flow of the page ([a3090f6](https://github.com/maxgfr/webindex/commit/a3090f6c2fa81f0e4d460976f993272a29a28f9a))
* **browser:** tighten what counts as an overlay, and read the page from an inert copy ([165634e](https://github.com/maxgfr/webindex/commit/165634e72ccd87bb06c2d2d3cd65e3fecb3348c9))


### Features

* **browser:** choose the browser kind, load unpacked extensions, keep one kind per profile ([55af6a9](https://github.com/maxgfr/webindex/commit/55af6a956d0ef3ccf5cafc32f79e4a968ebc5d13))
* **browser:** read a page in the browser without its overlays and consent panels ([2de59b1](https://github.com/maxgfr/webindex/commit/2de59b19ff429a1fe117e15a54439ff85b8c0612))
* **browser:** show overlays first in snapshots, and list their controls when a click lands on one ([ba67d17](https://github.com/maxgfr/webindex/commit/ba67d17355a483a51ac4d6575e547b6fec75cd2d))

## [1.27.1](https://github.com/maxgfr/webindex/compare/v1.27.0...v1.27.1) (2026-10-02)


### Bug Fixes

* **browser:** click an <input type=submit> instead of refusing it ([05a9433](https://github.com/maxgfr/webindex/commit/05a94337e6697db6c20ee0b944700269670e2b34))
* **browser:** cut a first snapshot line longer than --max-chars instead of dropping it ([fc63e87](https://github.com/maxgfr/webindex/commit/fc63e87dcbcff5102eb6f0b4dd7d9f32836d1e59))
* **browser:** give Page.navigate and history moves the navigation's own timeout ([d29252f](https://github.com/maxgfr/webindex/commit/d29252f350e6d3277ca59469b07038d7a77a3e4c))
* **browser:** hide only an editable node inside a text field, not any unnamed focusable one ([61a55f6](https://github.com/maxgfr/webindex/commit/61a55f6aaa4f7869f4f7359582f2e005536ce213))
* **browser:** never take an author shadow tree's text for its host ([c0b1288](https://github.com/maxgfr/webindex/commit/c0b1288c3d7230c5d97102c2d0be2d16b8eacddd))
* **browser:** no ref for the editor inside a text field ([b5103d0](https://github.com/maxgfr/webindex/commit/b5103d058ab3fca9257101a8a650dc5fbf4e13d7))
* **browser:** open a page that is shown but still loading, with a note ([f61cc7f](https://github.com/maxgfr/webindex/commit/f61cc7f5b00749453e5bcf8d4b9e9308ff0f4c36))
* **browser:** treat a committed navigation that has not loaded as opened, on every path ([b069cb4](https://github.com/maxgfr/webindex/commit/b069cb4ebe7268af2b6f4884172fc8eead018a7f))
* **cache:** retry a thin cached read in the browser when the fallback is on ([d92eb16](https://github.com/maxgfr/webindex/commit/d92eb167890dc4f8d096444e08d819faeaa5b688))
* **cache:** serve a read the browser could not better until its TTL ([97a2b76](https://github.com/maxgfr/webindex/commit/97a2b764d5e97750f8e402c994e1707dd6284afc))

# [1.27.0](https://github.com/maxgfr/webindex/compare/v1.26.1...v1.27.0) (2026-10-02)


### Bug Fixes

* **browser:** bound and cancel MCP browser waits, confirm unconfined uploads ([66eed06](https://github.com/maxgfr/webindex/commit/66eed06999b29c1c9227a9a548aca4f663060513))
* **browser:** check the WebSocket hop for loopback too ([83859d2](https://github.com/maxgfr/webindex/commit/83859d269206a7587a0dfdcf45e2241017255b85))
* **browser:** close only the very browser we started, and keep tab ids fixed ([35201f2](https://github.com/maxgfr/webindex/commit/35201f2f8e715d318f9ad02e72be2220e2cd11e2))
* **browser:** deliver messages before a close frame from the same chunk ([f4bcb9c](https://github.com/maxgfr/webindex/commit/f4bcb9c5bcfd458c0a255c0b320f6f6cbb47ad58))
* **browser:** dismiss every dialog a CLI command meets, refuse CLI dialog answers, name a frozen tab ([4ac921f](https://github.com/maxgfr/webindex/commit/4ac921f2733d8d60c01fd2a4a076e81709643ec8))
* **browser:** fail closed in the risk guard, match French verbs by stem, arm settle before the action ([c6ce6a9](https://github.com/maxgfr/webindex/commit/c6ce6a9c891e51441ef37301edaaa189d90f5acc))
* **browser:** guard accepting an irreversible JavaScript dialog over MCP ([93a92d6](https://github.com/maxgfr/webindex/commit/93a92d6e5109b99f09767f46b0a1dbf470bfbe98))
* **browser:** guard Enter and Space inside frames and shadow roots, refuse clicks on frames ([6c62b36](https://github.com/maxgfr/webindex/commit/6c62b36f515fc2c680a713b47b0db4eeb1bc8133))
* **browser:** guard the key and the control that really act, and stop an action a dialog cut short ([436bc98](https://github.com/maxgfr/webindex/commit/436bc98ad3de6eee8dffc77991534ab1a8497393))
* **browser:** hit-test in document coordinates, answer dialogs first, never leave one open across CLI commands ([2a18984](https://github.com/maxgfr/webindex/commit/2a189840a157131f76cc21433dd55225f5184110))
* **browser:** keep an attached browser out of profile requests and fetch reads ([45d292e](https://github.com/maxgfr/webindex/commit/45d292e1695eafd2af3a1fa0a7cbbbee0a9a9452))
* **browser:** keep the browser lock alive while its holder works, guard profiles in use ([213bb4a](https://github.com/maxgfr/webindex/commit/213bb4a5d0dde85c91d58addc0c3642ee657994d))
* **browser:** keep the connection open when a message listener throws ([7f123c8](https://github.com/maxgfr/webindex/commit/7f123c8336589ca3e53117d7b8065d4fb48b77e9))
* **browser:** no browser rung for webindex_fetch on a remote-reachable MCP server ([5450e88](https://github.com/maxgfr/webindex/commit/5450e88732b0cfd3fdecd0e7da3907a39a0801c8))
* **browser:** refuse error pages and downloads in fetch reads, close the browser a read launched ([ac54b01](https://github.com/maxgfr/webindex/commit/ac54b01a287f04291063990a31a858a3129a066a))
* **browser:** refuse overlapping profile import, classify browsers by file name, detect Windows lockfile ([1b1ee96](https://github.com/maxgfr/webindex/commit/1b1ee9689a919f440532b0255a0823df75675607))
* **browser:** settle waits for the navigating document's own load, not the old one's ([d60044d](https://github.com/maxgfr/webindex/commit/d60044d8c148164fa7a61a42e970ecde804cc33b))
* **browser:** trust load events over the old document's readyState, add settle cancel, let transport errors through the guard ([b503198](https://github.com/maxgfr/webindex/commit/b503198ecdff25b080f4a8d3d53d17629d685214))
* **browser:** wait --clear never counts a failed probe as clear; narrow the Cloudflare platform match ([5f60890](https://github.com/maxgfr/webindex/commit/5f6089048ccf0a9fd30389a8bb01e157a48d2977))


### Features

* **browser:** accessibility snapshot with stable refs ([50c8168](https://github.com/maxgfr/webindex/commit/50c81684e353d395adfef1a48bd03289844a6715))
* **browser:** browser detection and dedicated profiles ([f8b79f5](https://github.com/maxgfr/webindex/commit/f8b79f58af4a8ca7fe30c7d0c22956a93238f174))
* **browser:** browser rung for fetch (always | fallback) ([d2860af](https://github.com/maxgfr/webindex/commit/d2860af795a3966a024208d47ad40ee038114bb9))
* **browser:** CDP client and DevTools discovery ([0907c8b](https://github.com/maxgfr/webindex/commit/0907c8b190835bdbfad1ea038458b009b8762f6c))
* **browser:** challenge detection, irreversibility guard and waits ([f0339ee](https://github.com/maxgfr/webindex/commit/f0339eef034c1b3a4a1e59a9e242383cdd60ba83))
* **browser:** doctor reports browser readiness ([393b633](https://github.com/maxgfr/webindex/commit/393b63308f461d56e612e33e12cb69e41822b40b))
* **browser:** in-house WebSocket client for CDP ([c3f6129](https://github.com/maxgfr/webindex/commit/c3f61293d1baf17851b6e069fee65ac01aec56ee))
* **browser:** JSON network recorder ([a432e6f](https://github.com/maxgfr/webindex/commit/a432e6f50cdb89dc068e4c31e17d59e589ab6203))
* **browser:** launch policy and reconnectable browser session ([905809b](https://github.com/maxgfr/webindex/commit/905809b6ec47d815d3115a0be9ee0da50726d919))
* **browser:** MCP browser tools behind mcp --browser ([aefde02](https://github.com/maxgfr/webindex/commit/aefde02ef7adcf188897961d03453402c4edfd07))
* **browser:** public façade and library exports ([375aa00](https://github.com/maxgfr/webindex/commit/375aa00bab65665fec52cdf22ae90e8542c6501e))
* **browser:** ref-based page actions ([1e2c183](https://github.com/maxgfr/webindex/commit/1e2c1835753ddc6eeff189fcd2f2c50350c71898))
* **browser:** session state, refs store and injectable deps ([83c1d01](https://github.com/maxgfr/webindex/commit/83c1d01a0048396ef08ab0aee426396e122ce0fa))
* **browser:** webindex browser command and fetch --browser ([58e23bc](https://github.com/maxgfr/webindex/commit/58e23bc02639782f959335c1d2dc5094acbfa526))

## [1.26.1](https://github.com/maxgfr/webindex/compare/v1.26.0...v1.26.1) (2026-09-30)


### Bug Fixes

* **text:** give one slug to spellings of a non-ASCII name that differ in case or spacing ([09c3d6e](https://github.com/maxgfr/webindex/commit/09c3d6e5481269ecc98228a944ac1b689c1ce72c))

# [1.26.0](https://github.com/maxgfr/webindex/compare/v1.25.0...v1.26.0) (2026-09-30)


### Bug Fixes

* **video:** keep the catch-all extractor out under a policy, and pages apart ([9b76803](https://github.com/maxgfr/webindex/commit/9b76803fa5b41aacafbbde56e2cd8d61f505bdae))


### Features

* **video:** read any site yt-dlp supports, not only YouTube ([00dc339](https://github.com/maxgfr/webindex/commit/00dc3390b9640d1995908d8982b1f52504150730))

# [1.25.0](https://github.com/maxgfr/webindex/compare/v1.24.0...v1.25.0) (2026-09-30)


### Bug Fixes

* **video:** no-write, language and partial runs, downloads and replacements ([d33a873](https://github.com/maxgfr/webindex/commit/d33a873adf13a7976754c53378005436f755d2bf))


### Features

* **video:** read playlists and channels as a corpus, and serve video over MCP ([a12e2cd](https://github.com/maxgfr/webindex/commit/a12e2cd44d5017d3667ab8a978b92d06961c017c))

# [1.24.0](https://github.com/maxgfr/webindex/compare/v1.23.0...v1.24.0) (2026-09-30)


### Features

* **video:** extract what is on screen, aligned with what was said ([5a0ed36](https://github.com/maxgfr/webindex/commit/5a0ed36b86ad9563215f7bedb82c2bd4ef9b8030))

# [1.23.0](https://github.com/maxgfr/webindex/compare/v1.22.0...v1.23.0) (2026-09-30)


### Features

* **video:** keep a video on disk and search it without reading it again ([ae7b347](https://github.com/maxgfr/webindex/commit/ae7b347888834a9343bc740012ca171a6c18776c))

# [1.22.0](https://github.com/maxgfr/webindex/compare/v1.21.2...v1.22.0) (2026-09-30)


### Bug Fixes

* **video:** cancel, bound and harden the transcript ladder ([b6b614a](https://github.com/maxgfr/webindex/commit/b6b614af280f381ac24d20093ed06f67e6db7965))


### Features

* **video:** read a YouTube video as a citable, timestamped transcript ([0d545a7](https://github.com/maxgfr/webindex/commit/0d545a78836aeadc6d54214f68972ba002641b98))

## [1.21.2](https://github.com/maxgfr/webindex/compare/v1.21.1...v1.21.2) (2026-09-29)


### Bug Fixes

* **cite:** read no appendix heading inside a code fence ([cd69581](https://github.com/maxgfr/webindex/commit/cd6958168747715a0222001e783694c65793ab10))
* **cite:** split a group of file:line citations before reading it whole ([72dddb7](https://github.com/maxgfr/webindex/commit/72dddb73e2822ba0d89c765fe193c66259c78c22))
* **cli:** name NO_NPX, not an ignored engine list, for rungs doctor lists as off ([4260710](https://github.com/maxgfr/webindex/commit/4260710f27d12a6b8c9313c5e36664efccea35f7))
* **crawl:** ignore a data: or javascript: <base href> when reading links ([218035a](https://github.com/maxgfr/webindex/commit/218035a8f22aadbdd379fbedd5a69de7e5b44842))
* **crawl:** let a cancel end the per-host politeness wait ([f4b38f1](https://github.com/maxgfr/webindex/commit/f4b38f18dbb0e364c7daff8f3413cdd9e7354ea5))
* **crawl:** list a robots-refused URL once in `disallowed` ([f5516ab](https://github.com/maxgfr/webindex/commit/f5516ab3a26dfac0b6fa7bbcdaff497ecf2412ba))
* **crawl:** read a page whose path ends in .js, .css or .map ([216de5f](https://github.com/maxgfr/webindex/commit/216de5f7d50fbf6214864d3e347116cb8cde9cd2))
* **crawl:** read an Infinity budget or depth as unlimited again ([66254eb](https://github.com/maxgfr/webindex/commit/66254eb9d27abfea697ae2a3338b0a4ac4457959))
* **doc:** leave an empty ODP slide or ODS sheet unlisted, as OOXML does ([f2f1cb4](https://github.com/maxgfr/webindex/commit/f2f1cb4fb6edb00818d29cf117d79634e027aeb9))
* **doc:** read a tracked move in a .docx once, where it was moved to ([8105abc](https://github.com/maxgfr/webindex/commit/8105abcc49a40539edb81df650bc9df327694092))
* **feed:** keep the angle brackets an RSS title escapes once ([c2dc402](https://github.com/maxgfr/webindex/commit/c2dc402f60438f2bcb240b14d9aa231a98215b19))
* **firecrawl:** do not mark an instance down for this client's own deadline ([8ca9c01](https://github.com/maxgfr/webindex/commit/8ca9c01c6cfdd14439a214223032d485692e856c))
* **forge:** check every forge redirect against the public-only wall ([0b68726](https://github.com/maxgfr/webindex/commit/0b68726d8f276cdab87bf25e752be1674c911dbd))
* **forge:** report a secondary rate limit's own wait, not the primary reset ([ead6ed2](https://github.com/maxgfr/webindex/commit/ead6ed26674ea97e868ae22decee570a12ca2603))
* **forge:** retry forge calls under the shared request policy ([218c3db](https://github.com/maxgfr/webindex/commit/218c3dba9d240279e3aa7cc8b224474264cfb2c3))
* **forge:** say a token was withheld from an undeclared host, not "set it" ([3d78552](https://github.com/maxgfr/webindex/commit/3d78552c829d685b8b14c532cddffaf0521dec96))
* **mcp:** accept paths under --extract-root as the operator spelled it ([0073a8e](https://github.com/maxgfr/webindex/commit/0073a8ef2435a75318f270ae890afb5d5e3b0a66))
* **mcp:** apply the file walls to a forge tool's repo before probing the disk ([663b7cb](https://github.com/maxgfr/webindex/commit/663b7cba037ec501d91b0910471a78e134b991a9))
* **mcp:** check the served-resource allowlist before touching the disk ([3a20aeb](https://github.com/maxgfr/webindex/commit/3a20aeb0507bce4a7a6479f245badc2c51c50db6))
* **mcp:** read a relative checkout path against --extract-root ([2a02c21](https://github.com/maxgfr/webindex/commit/2a02c21bacef7e32d0dc368f0cac5d88a4d38e19))
* **mcp:** stop public-only refusals from naming what a host resolves to ([4911d99](https://github.com/maxgfr/webindex/commit/4911d99aef79c1670fdd4ae71337cb5ee54c1a72))
* **orchestrate:** give the runbook the widest batch the script hands out ([e1b04bd](https://github.com/maxgfr/webindex/commit/e1b04bdfaf2a9751ef635ef411098545061bcb47))
* **pdf:** hand cmd.exe one command line for the npx shim (DEP0190) ([5b27873](https://github.com/maxgfr/webindex/commit/5b278730ac3f686eed66532582bb042cddb8fab4))
* **pdf:** keep the OCR note when the budget reads 0 after the attempt ([f631d3b](https://github.com/maxgfr/webindex/commit/f631d3bdb997c24f63f96cb044b0d3b4e4169e38))
* **pool:** run a limit that is not a number sequentially, undefined included ([a0c16f5](https://github.com/maxgfr/webindex/commit/a0c16f53696afdd7b79819f8765b87a9dd427f6c))
* **rank:** end a host where Chinese, Japanese or Thai text runs on ([17d7c5c](https://github.com/maxgfr/webindex/commit/17d7c5c91438001e27fb4e99152403bf8cfa333a))
* **rank:** order a pool of two by score in diversify ([feec8fd](https://github.com/maxgfr/webindex/commit/feec8fdcd737739c3eeeac4499868cc2ebe8e19b))
* **rank:** rescale a fused lane's relevance so MMR cannot promote the worst page ([51dfd68](https://github.com/maxgfr/webindex/commit/51dfd68c503ca093bfff9b18083c9ac29b66b26a))
* **repo:** keep the leading slash of an absolute scp-style remote ([43e8ed7](https://github.com/maxgfr/webindex/commit/43e8ed7d5eb9eaa7a8e40e0c38331a4771ddee32))
* **repo:** keep www. on a host unless it is a public forge's browser alias ([149b940](https://github.com/maxgfr/webindex/commit/149b9403d7f01207ebd1f31cf6667b1c13867153))
* **repo:** let a refresh fetch even while another clone call is in flight ([6802f9f](https://github.com/maxgfr/webindex/commit/6802f9f94cf5100767839304a666b47a92872e4e))
* **repo:** make readable and hashed clone slugs two spaces that cannot meet ([1aa95c5](https://github.com/maxgfr/webindex/commit/1aa95c568c1bad61d18b2aa3d2b6b14244dc0c6f))
* **robots:** read a robots.txt redirect loop as no file, not as an outage ([7dd14aa](https://github.com/maxgfr/webindex/commit/7dd14aa75cf9bc40f6db47db00790ecbe339a393))
* **search:** do not sleep out the pause between pages past a budget or a cancel ([c7c474a](https://github.com/maxgfr/webindex/commit/c7c474af0ce7e78978ae886174680dfdd9836117))
* **search:** report a rung cancelled in flight as not tried, not unreachable ([ee23566](https://github.com/maxgfr/webindex/commit/ee23566ef6453bafd00cbac91d47a215cac08015))
* **search:** send SearXNG a language its own check accepts ([611768f](https://github.com/maxgfr/webindex/commit/611768fcc7b0422b7d4fc29766256ac75bee9a94))
* **stack:** refuse a default per-user directory that is a symbolic link ([8e03b41](https://github.com/maxgfr/webindex/commit/8e03b4144f5e6f4c8035cca50b17a6cd966cbaf0))


### Performance Improvements

* **repo:** trim slug dashes and file:// slashes in linear time ([8e6c889](https://github.com/maxgfr/webindex/commit/8e6c8897ecf7cdaee4372c3087dff41262eabaed))

## [1.21.1](https://github.com/maxgfr/webindex/compare/v1.21.0...v1.21.1) (2026-09-29)


### Bug Fixes

* **cache:** use the default cache directory only once it proves to be yours ([7c91077](https://github.com/maxgfr/webindex/commit/7c91077859eb40d3511a2731682ca94d7669d288))
* **cache:** warn once when the default cache directory is refused ([d8d83b8](https://github.com/maxgfr/webindex/commit/d8d83b8db5f0d087353a03229abdc5d7578c68e1))
* **charset:** honour <meta charset> in every body the extractor reads as HTML ([acf012f](https://github.com/maxgfr/webindex/commit/acf012f8a0171d970b8e2fc364921b10aea71a55))
* **charset:** keep a UTF-8 page UTF-8 when one stray byte sits mid-body ([390b6f5](https://github.com/maxgfr/webindex/commit/390b6f5e1475090dbc0dcdf545904c983cb35509))
* **doc:** leave tracked deletions out of OpenDocument text ([96a80f1](https://github.com/maxgfr/webindex/commit/96a80f1638488314e0e32117a6c1ee81a5e927ed))
* **doc:** meter office table rules for the whole document, and keep a run of empty rows to one ([8e95b38](https://github.com/maxgfr/webindex/commit/8e95b38e9e75441a7676836990ebdeff35798239))
* **fetch:** detect role=main whatever the case it is written in ([fcac5fa](https://github.com/maxgfr/webindex/commit/fcac5fa9b02f5924ae1299460a881612dc9839eb))
* **fetch:** flag Cloudflare's "Sorry, you have been blocked" page as a wall again ([b4f8d0a](https://github.com/maxgfr/webindex/commit/b4f8d0a6dcc7dfc0b767b84edcf8125bcf50ab4b))
* **fetch:** let a cancel end httpGet's back-off wait ([63b1010](https://github.com/maxgfr/webindex/commit/63b10109e428cd470cf5b462227e45bfe69aade2))
* **fetch:** restore a <pre> set inside a heading instead of leaking its NULs ([4ad8022](https://github.com/maxgfr/webindex/commit/4ad8022d9fee836e1e03c9ea8e05867ea935e64c))
* **fetch:** restore an inline <pre> slot without a control-character regex ([d8d7ad7](https://github.com/maxgfr/webindex/commit/d8d7ad76a10387ce5901c6898470606021645f7e))
* **html:** take no <script> quoted in an attribute or a title for one ([0791219](https://github.com/maxgfr/webindex/commit/0791219a7f469235d89e8851d8f9f448cd058d20))
* **markdown:** apply a relative <base href> once in fetch --format markdown ([acf336a](https://github.com/maxgfr/webindex/commit/acf336a778f21f450b73901498d7a9fafe621911))
* **markdown:** drop a javascript:/data: link hidden behind leading control characters ([b275b83](https://github.com/maxgfr/webindex/commit/b275b838c38c41ba409983666590598675acbf22))
* **markdown:** escape a '<' or '&' an element splits from the rest of its tag ([6c0f152](https://github.com/maxgfr/webindex/commit/6c0f152367ab950ecb3cf25c3d6fa50a85e60c3a))
* **markdown:** escape a heading title made only of '#' ([d616691](https://github.com/maxgfr/webindex/commit/d616691541ad3bd9202c9fb74cecb0ab8542d0e4))
* **markdown:** escape a single tilde that could close a GFM strikethrough ([f2dcc98](https://github.com/maxgfr/webindex/commit/f2dcc9813e8398581de3e8576670bf54d25f478c))
* **markdown:** keep the blank line a nested list needs to be a list ([341d3c4](https://github.com/maxgfr/webindex/commit/341d3c477096f41960280e82e4e93dab6f77c15c))
* **markdown:** keep two adjacent lists of the same kind apart ([5477868](https://github.com/maxgfr/webindex/commit/5477868877df6cddd62e523658c5ee9a0e5a692e))
* **markdown:** move an emphasis's edge punctuation outside its markers against a letter ([355692d](https://github.com/maxgfr/webindex/commit/355692dcced84c5c70cf49cade204e3dd116b2e4))
* **markdown:** percent-encode a backslash in a link destination ([af3dad6](https://github.com/maxgfr/webindex/commit/af3dad60fd2630e4d493b899c8c0a7a614eca25d))
* **markdown:** write a rule as *** so an <hr> opening a list item stays in it ([a7542a8](https://github.com/maxgfr/webindex/commit/a7542a8623a61561009f7e4e76419328b64c59e7))
* **pdf:** cap the native reader's ASCII85 decode like an inflation ([fee134e](https://github.com/maxgfr/webindex/commit/fee134e7ae9fb38d20a84b7ace483f69e6121103))
* **pdf:** report a tool's error, not Node's throw site or local paths, as its failure ([e4982a3](https://github.com/maxgfr/webindex/commit/e4982a3dccf2d428154a0a51817d1913ad82305f))
* **structured:** rank the work a page presents above an Organization subtype ([093b0e9](https://github.com/maxgfr/webindex/commit/093b0e9fa0da4e7bd61cadea3bfa05208d79f5ed))
* **structured:** skip a JSON-LD block nested deeper than any real one ([9a965d5](https://github.com/maxgfr/webindex/commit/9a965d51d60d2e459b3fd57df85b4473efb0f5da))
* **structured:** skip comments while scanning for JSON-LD blocks ([fb7f267](https://github.com/maxgfr/webindex/commit/fb7f2672d992da51ab2d9d43a66610b8d09e0c29))
* **text:** keep a '+' after a digit out of the keyword ("Node 18+" is 18) ([cc8ee1a](https://github.com/maxgfr/webindex/commit/cc8ee1a528ab9b000ae3d40e6147e91d895f9907))
* **text:** keep a French or German stopword written in capitals as a term ([73ad2ad](https://github.com/maxgfr/webindex/commit/73ad2adbdae28b960bc1ab2c17f18b7555e08268))
* **text:** read a heading's '\#' as a hash, and its closing run only after a space ([5dd27c8](https://github.com/maxgfr/webindex/commit/5dd27c8bd915a918132d1b3d77b07e7becf1b208))


### Performance Improvements

* **fetch:** download no more of a body declared too large than it can use ([fb7c691](https://github.com/maxgfr/webindex/commit/fb7c69109a52db446c9c1d356ee73ea780e08cc2))
* **structured:** dedupe meta authors through a Set, and bound the list ([713bba5](https://github.com/maxgfr/webindex/commit/713bba5f8d31da3c66d72d429b16e6279bde6eb1))

# [1.21.0](https://github.com/maxgfr/webindex/compare/v1.20.0...v1.21.0) (2026-09-28)


### Bug Fixes

* **build:** check-vendorable sees dynamic imports and requires too ([3e14443](https://github.com/maxgfr/webindex/commit/3e144439dfca15ce4cc9c9fb8194dd8fcea7f9d1))
* **cache:** clean and count only the cache's own files, default to a per-user dir ([f18ef67](https://github.com/maxgfr/webindex/commit/f18ef67912c8bb02f6635acf164be98204c929c1))
* **cache:** revalidate once, keep a 304's validators, cache Firecrawl fallbacks, key reads by consent/full-page ([4ef3f6b](https://github.com/maxgfr/webindex/commit/4ef3f6b6e5536a99416375c6ad306d7115aa84f2))
* **changed:** hash raw bytes, keep a 304's fresh observation, let the hash outrank validators ([9b351e3](https://github.com/maxgfr/webindex/commit/9b351e39f93c26b3ab3672091a765c9e08827971))
* **charset:** read meta charsets as the prescan does, honour XML declarations, rescue undeclared Latin-1 ([e73bebf](https://github.com/maxgfr/webindex/commit/e73bebfbd977678c17c521f27a9c646405a6bf08))
* **charset:** respect quotes when finding a meta tag's end ([40afe0c](https://github.com/maxgfr/webindex/commit/40afe0cf87c0b18eae7de3e2add1e7b86b60b6b1))
* **citable:** cite Bugzilla, refuse the JSON APIs, and read arXiv and PMC links ([4154250](https://github.com/maxgfr/webindex/commit/41542504cdef19c309811c565db27a43a332ed8f))
* **cite:** read million-scale figures, nested fences, i18n appendices and reference definitions ([5e91a8e](https://github.com/maxgfr/webindex/commit/5e91a8efa2cf61e0eba6950db51202a40e5651d7))
* **cli:** doctor says what each extraction rung will do, not that it is enabled ([47617a0](https://github.com/maxgfr/webindex/commit/47617a0ed0e7e74d3ccc046cf06f07debc131adc))
* **cli:** fetch says its note on stderr when it also has text ([ce25bed](https://github.com/maxgfr/webindex/commit/ce25bedee08d577efe895f968afe600373da720b))
* **cli:** refuse a budget of nothing, a stray argument and a value outside its set as usage errors, and answer `<command> --help` ([0ec8675](https://github.com/maxgfr/webindex/commit/0ec8675c99dcb303d578ce4dbaa37cdbfd28bfb9))
* **cli:** run when started under any file name, not only one named webindex ([4ac8233](https://github.com/maxgfr/webindex/commit/4ac8233ddfeadc13944384f238e0c1f26a042c7b))
* **cli:** say robots checks were switched off, not that there was no file ([8ff91ad](https://github.com/maxgfr/webindex/commit/8ff91ad66a5710fc2bc221defdb53f4e1e930839))
* **cli:** stop quietly on EPIPE, and load node:http only for the HTTP transport ([aa7aeb8](https://github.com/maxgfr/webindex/commit/aa7aeb8647aa148ef45f55192e107606b1e403a0))
* **crawl:** bound requests, follow the seed's own redirect, and hold a throttled host ([3ee5efb](https://github.com/maxgfr/webindex/commit/3ee5efbc56e76a2cb61680803b7c9f60fcf9eff1))
* **crawl:** read links by tag and attribute name, in linear time ([99d8403](https://github.com/maxgfr/webindex/commit/99d8403826dd59d93b050642abc9231aa062df3c))
* **embed:** task prefixes for the model, no batches after a failure, a down server re-probed, fusion by position ([6c6e684](https://github.com/maxgfr/webindex/commit/6c6e684eddca0bb0f909b2e6e32ec7f6a74c5467))
* **engines:** page DuckDuckGo by its own Next form, and ask it for no region by default ([6d6b145](https://github.com/maxgfr/webindex/commit/6d6b14592f58a6ecb4e5ed9a1e00aadec585778c))
* **engines:** parse the engines' real markup, in linear time ([373835f](https://github.com/maxgfr/webindex/commit/373835f1fa6568a1aeb59a2f342d0cbd4283e142))
* **exec:** kill a timed-out command's whole tree, decode split UTF-8, never throw on NUL ([676b055](https://github.com/maxgfr/webindex/commit/676b05585f4e17963dd65a5439a929534bd1ce63))
* **feed:** read feeds and sitemaps the way their formats are written ([a6d08bb](https://github.com/maxgfr/webindex/commit/a6d08bb2da2bd0756a31b5887847ca22aca60376))
* **fetch:** cleanInline strips formatting markup, not every angle bracket ([61efdae](https://github.com/maxgfr/webindex/commit/61efdaea74a2cc630e6b20348102378833e5399f))
* **fetch:** decode character references by the HTML spec's rules ([279c734](https://github.com/maxgfr/webindex/commit/279c734c750877724559c225164f0b8fc87f22d9))
* **fetch:** drop navigation, banner and contentinfo landmarks like <nav> and <footer> ([a601e07](https://github.com/maxgfr/webindex/commit/a601e079f2d2fa4b1f6ecfea1266f2dd9d210722))
* **fetch:** flag a wall by its shape, not by one phrase ([e00c128](https://github.com/maxgfr/webindex/commit/e00c12817bbb0f0f75a58225a1ed3d86413ec635))
* **fetch:** gate the consent filter on banner voice and button length ([7b4b3ac](https://github.com/maxgfr/webindex/commit/7b4b3ac0b5e8b98bac8f52de2e392b0f2ea78425))
* **fetch:** honour a long Retry-After instead of retrying through it ([6252205](https://github.com/maxgfr/webindex/commit/625220538fdce9d012b9693caecc06159328dcc2))
* **fetch:** htmlToText reads headings, inline markup and <pre> as rendered ([283acd4](https://github.com/maxgfr/webindex/commit/283acd45276cbaf6bbf5b64bf99bffe22429a201))
* **fetch:** keep attribute and permalink scans linear; share HTML primitives ([87e10bb](https://github.com/maxgfr/webindex/commit/87e10bba0d09d7814d1be7f67fa0e58df152886e))
* **fetch:** keep htmlToText and extractMainHtml linear on hostile markup ([f7a5640](https://github.com/maxgfr/webindex/commit/f7a5640959657e95c7bd170cb70ee817340fc13c))
* **fetch:** pick the right main region — role=main, sibling posts, no script bytes ([d4926d5](https://github.com/maxgfr/webindex/commit/d4926d549c3f2e8360be72a04136f33fbf691c64))
* **fetch:** read a text body's capped prefix whatever its Content-Length ([58c0eec](https://github.com/maxgfr/webindex/commit/58c0eec31e38860383371e0fb5f90650f1ad487c))
* **fetch:** report the real network failure and stop retrying permanent ones ([40eefb6](https://github.com/maxgfr/webindex/commit/40eefb63cff588ff9940b9788736dcecc31286ba))
* **fetch:** resolve the canonical, and title pages from their own name ([acdcc9d](https://github.com/maxgfr/webindex/commit/acdcc9dbdda2b9cbeb8fe054e83e597d97d31a40))
* **fetch:** route documents by their bytes, never return raw binary as text ([2886db8](https://github.com/maxgfr/webindex/commit/2886db87ba509f756e8a81bea5dc95756addd56e))
* **fetch:** still refuse an over-long answer to a Range request unread ([c53a9df](https://github.com/maxgfr/webindex/commit/c53a9df3149a046c2a865f28dcf05206ed726d5d))
* **firecrawl:** make the search rung work on /v1, honour the limit and locale, cite the post-redirect URL, and drop a dead instance ([8f78eba](https://github.com/maxgfr/webindex/commit/8f78ebaa5f704b619f84e142ae8a6b0d270f6394))
* **forge:** let GitHub rank a search by relevance, and relax a search that matched nothing ([fba88f5](https://github.com/maxgfr/webindex/commit/fba88f5af088fc0dbf8711da146f7519e77f26e0))
* **forge:** read Gitea and GitLab by their own field names, and link releases and tags ([a798948](https://github.com/maxgfr/webindex/commit/a79894885564fa2b079cd2a878c64202b9cffd47))
* **forge:** say which failure it was — missing, bad token, quota, outage or network ([7bd9fe4](https://github.com/maxgfr/webindex/commit/7bd9fe4cd161c139b55c91aee47a3d4e959727ac))
* **forge:** send a token only to its own forge, and never across a redirect ([b7ccc9f](https://github.com/maxgfr/webindex/commit/b7ccc9f3eeb5d568a388ba68fbe4eb60537857d3))
* **locale:** read a language tag's script and region properly, and speak DuckDuckGo's own kl codes ([911a9be](https://github.com/maxgfr/webindex/commit/911a9beb5f57cd618dff03e90f9ec4688125e132))
* **markdown:** headings without their self-links, MDN's code language, and a list nested with no item round it ([ae67271](https://github.com/maxgfr/webindex/commit/ae67271f042a74c6575f1d5cef20364dcec2399a))
* **markdown:** ignore a data: or javascript: <base href>, as a browser does ([2f0b17d](https://github.com/maxgfr/webindex/commit/2f0b17db80a305dab053e3eecb00329a427127de))
* **markdown:** no image from a "!" before a link, and code laid out in a table stays verbatim ([05cffe2](https://github.com/maxgfr/webindex/commit/05cffe21d643940744c1b4a463e19d3c0b292d0b))
* **mcp:** answer no responses, reject ids and arguments of the wrong shape, serve only listed resources ([5d01809](https://github.com/maxgfr/webindex/commit/5d01809101b681435f43e031a5176a8145dbd355))
* **mcp:** keep reading stdin while every slot is busy, and read batches the way each revision does ([b6c99c1](https://github.com/maxgfr/webindex/commit/b6c99c13cb6629fd823b0d712abe57e39f471b19))
* **mcp:** say in the tool declarations the limits a call will actually meet ([5dc29d8](https://github.com/maxgfr/webindex/commit/5dc29d87f764389a9d6680dd1bcca44e295a3241))
* **mcp:** stream SSE only for a request with a usable id ([1e7f23b](https://github.com/maxgfr/webindex/commit/1e7f23b919d846e5260328abacffd606194ca66a))
* **mcp:** write no SSE event to a client that already hung up ([c196a49](https://github.com/maxgfr/webindex/commit/c196a49d9829329f7d7efd88023fc8e590285ec2))
* **orchestrate:** the runbook counts the agents the script launches, shq folds a lone CR, envInt says it clamps ([cc314bd](https://github.com/maxgfr/webindex/commit/cc314bd10c1ffcd129c61d54f0ed0c68c7b38c2e))
* **pdf:** let the quality gate pass form feeds and fill-in rules, in one pass ([4ff7fef](https://github.com/maxgfr/webindex/commit/4ff7fefac0cec58744ac0eb6104887abdae48f5a))
* **pdf:** make the native reader linear-time and bounded, and read what it misread ([2c93192](https://github.com/maxgfr/webindex/commit/2c93192452ffe7f27c6cbf982031f7aa9cec1ef0))
* **pdf:** name a failing tool once when its own message already does ([d2e1b5c](https://github.com/maxgfr/webindex/commit/d2e1b5c11ea6c017a91081b1ee2df6dfa4119810))
* **pdf:** read PDF_ENGINE and DOC_ENGINE as comma lists, and say what was ignored ([6453bf2](https://github.com/maxgfr/webindex/commit/6453bf23cb541e947a32900c38c705adacd68a56))
* **pdf:** reserve the OCR budget before converting, not after ([4dd4c7c](https://github.com/maxgfr/webindex/commit/4dd4c7c5970f5bc84bbad241bc469e36080fa409))
* **pdf:** run the npx.cmd shim through a shell on Windows ([dda6a7c](https://github.com/maxgfr/webindex/commit/dda6a7c772100c0d9e32b38cb6c6caf285e921f2))
* **pdf:** tell a rung that cannot run from one that rejected a document ([af9b9ff](https://github.com/maxgfr/webindex/commit/af9b9ff866e5832c6360085eac1e5f62218b7f18))
* **pool:** run a NaN width sequentially, and start nothing after a rejection ([d972710](https://github.com/maxgfr/webindex/commit/d972710331e91774e9772a465768548e88b899a1))
* **providers:** refuse a multi-record efetch, and recognise landing URLs with a query, a fragment or the legacy NCBI paths ([d51ae70](https://github.com/maxgfr/webindex/commit/d51ae70ed964cf32aa3d0d0c97649bb7029b7ff0))
* **rank:** relevant before irrelevant in MMR, CJK/Indic/identifier terms, machine-independent ties ([35cd360](https://github.com/maxgfr/webindex/commit/35cd36029f4ae9074acb35722723cfdbd97420a2))
* **registry:** answer an empty package name without asking any registry ([155779d](https://github.com/maxgfr/webindex/commit/155779d4acf1a8d64c23f5165ce5ff9b584b3d36))
* **registry:** read crates.io's 400 for an impossible version as "no", and say why a registry failed ([77b4e2c](https://github.com/maxgfr/webindex/commit/77b4e2cfba85954cd5345ed483e87bf52ebb9145))
* **registry:** stop at a registry that failed, answer the version asked for, and read modern metadata ([5e79ab6](https://github.com/maxgfr/webindex/commit/5e79ab6fb7018d47997543cba913e45034910ac6))
* **repo:** an empty branch still means the default clone, and cleanup never masks a clone error ([a8ff238](https://github.com/maxgfr/webindex/commit/a8ff238d2306a5b68fec4b5212da5706c30b5160))
* **repo:** one clone per repository and branch, cloned once, refreshed honestly ([cd1209b](https://github.com/maxgfr/webindex/commit/cd1209b63a2f3242206e0de3e9602e4a0bb82cb9))
* **repo:** read owner/repo out of a browser URL, keep ssh transports, refuse dot segments ([9f2db03](https://github.com/maxgfr/webindex/commit/9f2db036df25a7d3767e0572c1dff152bdbeb3d2))
* **robots:** match rules in linear time, and read the file the way RFC 9309 does ([a5b9419](https://github.com/maxgfr/webindex/commit/a5b94195418fa5cc55cd31b04572902a5e7b0cd6))
* **search:** abort the SearXNG or engine request in flight when the search is cancelled ([1b1f85e](https://github.com/maxgfr/webindex/commit/1b1f85e693498550bdc272c8438f26c0e11106dd))
* **search:** bound a search in time — no retries inside the cascade, and an overall budget ([5638600](https://github.com/maxgfr/webindex/commit/56386005fbe6411164143dec97cf91dc103f6478))
* **search:** count a sliver of budget left after an abort as spent ([9800cd7](https://github.com/maxgfr/webindex/commit/9800cd70044230dc05dcf41c99a4d54438ee0644))
* **search:** let a "down" probe verdict expire, check SearXNG is SearXNG, and name a json-disabled instance ([c8bf310](https://github.com/maxgfr/webindex/commit/c8bf31090aa118a99f2ea737f30b99a73d196559))
* **search:** name the caller's budget, not what was left of it, when SearXNG is never asked ([c98d168](https://github.com/maxgfr/webindex/commit/c98d1682a3e3d884e7828e803c2048a1734be5d0))
* **search:** say "nothing was searched" when no rung answered, and report each rung's outcome as data ([94b4e57](https://github.com/maxgfr/webindex/commit/94b4e57f54b1b7fe916df24d817752f84571ac24))
* **search:** spend SearXNG's probe from the same budget, and do not query once halted ([32bf20e](https://github.com/maxgfr/webindex/commit/32bf20ed2db6c0c961e3f29a5591c1f89714a6f5))
* **skillkit:** recall says when it compared nothing, and repin/finish name the missing gh ([5cb77ff](https://github.com/maxgfr/webindex/commit/5cb77ffea376c9f646b5b369ba7a07872d7e83bf))
* **skillkit:** vendor without gh, scaffold CI that never runs `npx webindex`, and a current minRef ([0ddedb5](https://github.com/maxgfr/webindex/commit/0ddedb5905933073c57558bbae7216c04a7f7bc9))
* **stack:** hold the default cache location's per-user directory to the ownership rule ([220f089](https://github.com/maxgfr/webindex/commit/220f0898f1e946eef365199acba314f565a893dc))
* **stack:** keep the compose file beside the fetch cache, refuse one it cannot vouch for, and name a stopped daemon ([bfd5bf6](https://github.com/maxgfr/webindex/commit/bfd5bf6679ccabe4e1316fc84830f34f780a76df))
* **stack:** refuse a stack in a world-writable directory, and end the ownership walk at the cache root however it is spelled ([7759f83](https://github.com/maxgfr/webindex/commit/7759f83059befbffc58b3633751c622103316814))
* **structured:** describe the page's primary entity, with every author and a real canonical ([333f2d3](https://github.com/maxgfr/webindex/commit/333f2d38087fb9b8173fc56fc30e4598727d56a3))
* **structured:** name the site from a news publisher, and drop an unresolvable URL ([c6facbe](https://github.com/maxgfr/webindex/commit/c6facbeb48d1dbaceabf3cdba73f879d35cfdd0f))
* **tables:** read tables with a linear tokenizer that knows HTML's table rules ([b03b824](https://github.com/maxgfr/webindex/commit/b03b8242499b008770b0356fe101c5a26616f0f9))
* **text:** keywords and the matcher read Hindi, Thai, Tamil and CJK as bm25Tokenize does ([649d3e0](https://github.com/maxgfr/webindex/commit/649d3e04120c9efec92ec3696362c31d5d4fc63b))
* **text:** match short keywords as words, keep C++/C#/.NET/HTTP/2, fold ligatures ([e0cfb96](https://github.com/maxgfr/webindex/commit/e0cfb9657e3e6790f4292fa0e1294176c47e0255))
* **text:** suffix a lossy slug with a hash, so two repositories never share a clone ([8de088f](https://github.com/maxgfr/webindex/commit/8de088f02413b8c584b22a47309646b8f357abb6))
* **url:** keep ?ref=, and strip the click ids canonicalizeUrl kept ([69719c8](https://github.com/maxgfr/webindex/commit/69719c8ee6cbaf01da51df63a1946b005250d64a))
* **vector:** chunk upserts under Qdrant's request cap, refuse a collection of another dimension ([54029ba](https://github.com/maxgfr/webindex/commit/54029ba2529a99ba7d9b57e50ea2fdd7ce9e350b))


### Features

* **cite:** read grouped and doubly-bracketed citations as their parts ([9ab2808](https://github.com/maxgfr/webindex/commit/9ab28086564fa1275bf121057b1f591f5ed3a838))
* **cli:** `webindex help <command>` answers for that command ([51cb83a](https://github.com/maxgfr/webindex/commit/51cb83a09213e17e91108ca9e4c6e9b10fc1993d))
* **cli:** crawl --prefix and --no-sitemap, and one answer for --max 0 ([3f01184](https://github.com/maxgfr/webindex/commit/3f01184570d0850b32ddb4029fad454268d0cf78))
* **cli:** doctor --json and cache clean --json, and say which commands take --json ([931b4e0](https://github.com/maxgfr/webindex/commit/931b4e025f7b5d3fbbe07ee5481002aaefe0790d))
* **cli:** fetch several URLs in one run ([482ffbd](https://github.com/maxgfr/webindex/commit/482ffbdf4f827790f3dde2d1dc8e648ab334ffc0))
* **cli:** opt-in fetch cache (--cache/--refresh/--offline, MCP `cache`) and provenance in the output ([83ed060](https://github.com/maxgfr/webindex/commit/83ed0602e184334ca67956b34e98b98895b3105f))
* **cli:** tables and meta read a saved page, and extract, tables and meta read stdin for - ([43f54ce](https://github.com/maxgfr/webindex/commit/43f54cebf88039438dccd0c82e47f4f115054375))
* **doc:** built-in office reader shows dates, slide titles and tables, styled headings and lists ([b374d5e](https://github.com/maxgfr/webindex/commit/b374d5e9a778984325a535fa7dc8f6a79c4eed86))
* **doc:** read an OpenDocument presentation's titles and notes as a .pptx's ([5d7e5ea](https://github.com/maxgfr/webindex/commit/5d7e5ea7b45cb161d0e0521cbbf0c8ea89fa843d))
* **doc:** read OOXML and OpenDocument with a built-in, bounded last rung ([ff5c2ab](https://github.com/maxgfr/webindex/commit/ff5c2ab75c70457162db66effa8149a0f2ba85b9))
* **embed:** embed a file of texts in one run; say plainly that webindex_embed fails without a server ([81e9038](https://github.com/maxgfr/webindex/commit/81e903896720debeffff8a0ff3e724c306a74cd9))
* **fetch:** --format markdown on fetch and extract, and a format argument on their MCP tools ([178b932](https://github.com/maxgfr/webindex/commit/178b932676c0f389fd1b38b9aa79255b5f11c4b2))
* **fetch:** make the request timeout configurable and stop retrying it ([18b7e20](https://github.com/maxgfr/webindex/commit/18b7e204731028fcf1aeb3535bdd8c496aea07d3))
* **forge:** self-hosted forges, a local checkout as its origin, and a tags command ([6da888f](https://github.com/maxgfr/webindex/commit/6da888f2052a6deeb2d7cf23a908879d9eb557fb))
* **markdown:** htmlToMarkdown, HTML to CommonMark without a DOM ([b4a0513](https://github.com/maxgfr/webindex/commit/b4a0513e05dbbee74cf6aa2e2dc3ac3fdbcfd0af))
* **mcp:** annotate every webindex tool as read-only, and the web-facing ones as open-world ([a7e4277](https://github.com/maxgfr/webindex/commit/a7e4277d817dcf1209997404ae20aec64e3ffce3))
* **mcp:** cancellation stops the work, and long tools report progress ([5baa247](https://github.com/maxgfr/webindex/commit/5baa247489ac8026cb24e8d2a6705a796ead68e5))
* **mcp:** opt-in walls for a server others can reach — public addresses only, one directory, a bearer token ([a6eb7d8](https://github.com/maxgfr/webindex/commit/a6eb7d8e974c29ac1c102e5885e0e27f43e4ecce))
* **rank:** fuse a document's own score and an optional dense lane; say when nothing matched ([5806839](https://github.com/maxgfr/webindex/commit/5806839235c2a1509f815d90ca585bf2626e8f2e))
* **rank:** report which URL each collapsed near-duplicate duplicated ([ab0f43e](https://github.com/maxgfr/webindex/commit/ab0f43eaf25bea5e8efe797d061cc200bdc2c6d4))
* **search:** --region on the CLI, and region and pages on webindex_search ([dd1044b](https://github.com/maxgfr/webindex/commit/dd1044b9889b1ba6459a58994fa6310a48427d9b))


### Performance Improvements

* **pdf:** find each npx rung's executable once, then run it directly ([82275d7](https://github.com/maxgfr/webindex/commit/82275d7c304bc9dc52ed440c4e32081003ce485b))
* **rank:** cache each identifier's inner words by raw token ([5e0d5d5](https://github.com/maxgfr/webindex/commit/5e0d5d504d0e3c425615b3e133b1b4810e918db1))
* **rank:** exact MMR by interned-token merge, a bounded window in rank, one tokenisation per body ([d9300d6](https://github.com/maxgfr/webindex/commit/d9300d67fafb576ce60daa4e1d9036d653c05ee8))
* **text:** look extra stopwords up in a set instead of scanning them per token ([9e89616](https://github.com/maxgfr/webindex/commit/9e89616a3a4f1dde997d1d8d46caf57418560083))

# [1.20.0](https://github.com/maxgfr/webindex/compare/v1.19.7...v1.20.0) (2026-09-12)


### Bug Fixes

* consent filter keeps short lines that only name a regulation ([bc3b09b](https://github.com/maxgfr/webindex/commit/bc3b09b0f7dce59ca7b53a42703ef1b85ed7d039))
* consent filter no longer drops short prose that merely mentions cookies ([565b76f](https://github.com/maxgfr/webindex/commit/565b76f71d57140cb3132ca49384464c6b83ad94))
* extract decodes local files by BOM and meta charset, with a Windows-1252 rescue ([297124c](https://github.com/maxgfr/webindex/commit/297124ce91cfd39259b7c35d19d02b6d2a17b94b))
* quote-aware tag matching and raw-text blocks before comments in htmlToText ([7939732](https://github.com/maxgfr/webindex/commit/7939732526c841c743a6af4586f85b00874b32dd))
* strip comments and raw-text blocks in one pass, sniff charset only for HTML ([2c0c15e](https://github.com/maxgfr/webindex/commit/2c0c15e2659503e5b92e252969f59bd737219b51))


### Features

* extract applies the same main-content and consent pipeline as fetch (--full-page opts out) ([abbafbc](https://github.com/maxgfr/webindex/commit/abbafbca9189ae8bb8441a5bc9720b811a9731b8))

## [1.19.7](https://github.com/maxgfr/webindex/compare/v1.19.6...v1.19.7) (2026-09-09)


### Bug Fixes

* **skills:** preserve manual invocation across agent hosts ([acd25f8](https://github.com/maxgfr/webindex/commit/acd25f8c8a687fccfe7667c43e0706ac9c9d992c))

## [1.19.6](https://github.com/maxgfr/webindex/compare/v1.19.5...v1.19.6) (2026-09-09)


### Bug Fixes

* keep HTML API reference pages citable ([046fab7](https://github.com/maxgfr/webindex/commit/046fab7c8daeda6513b28d89f0240b563f34d232))

## [1.19.5](https://github.com/maxgfr/webindex/compare/v1.19.4...v1.19.5) (2026-09-09)


### Bug Fixes

* harmoniser le chemin d’orchestration dans les déclarations ([c64c758](https://github.com/maxgfr/webindex/commit/c64c75883094f2823c0093eb3c375ea615c71ecf))

## [1.19.4](https://github.com/maxgfr/webindex/compare/v1.19.3...v1.19.4) (2026-09-08)


### Bug Fixes

* **skillkit:** keep workflow updates outside bot repins ([dbf3941](https://github.com/maxgfr/webindex/commit/dbf39418e211b2519e7f89c15425751345f55ed1))

## [1.19.3](https://github.com/maxgfr/webindex/compare/v1.19.2...v1.19.3) (2026-09-08)


### Bug Fixes

* **skillkit:** complete workflows on the fork origin ([62b0667](https://github.com/maxgfr/webindex/commit/62b0667ff63769a259238583eb608075ee232218))

## [1.19.2](https://github.com/maxgfr/webindex/compare/v1.19.1...v1.19.2) (2026-09-08)


### Bug Fixes

* **skillkit:** attribute symbol usage to the imported engine ([cced85c](https://github.com/maxgfr/webindex/commit/cced85cebe333284858f048ad4d7c8beaaa3425d))

## [1.19.1](https://github.com/maxgfr/webindex/compare/v1.19.0...v1.19.1) (2026-09-08)


### Bug Fixes

* **skillkit:** verify lazy engine versions and ship workflow contract ([aa7e175](https://github.com/maxgfr/webindex/commit/aa7e175bcf3e8e1cd85e2a4dc1e42b8d1a87966f))

# [1.19.0](https://github.com/maxgfr/webindex/compare/v1.18.10...v1.19.0) (2026-09-08)


### Features

* **skillkit:** share verified engine repins and publication recovery ([1f15b78](https://github.com/maxgfr/webindex/commit/1f15b785331f6a03576db2741c015808d5f0b2d8))

## [1.18.10](https://github.com/maxgfr/webindex/compare/v1.18.9...v1.18.10) (2026-09-07)


### Bug Fixes

* harden retrieval and MCP workflows with verified integrations ([9341b72](https://github.com/maxgfr/webindex/commit/9341b723a3504439e8ea0b21f99b5688fc770f02))

## [1.18.9](https://github.com/maxgfr/webindex/compare/v1.18.8...v1.18.9) (2026-09-03)


### Bug Fixes

* **docs:** describe bounded registry requests ([23a7100](https://github.com/maxgfr/webindex/commit/23a71002b8ceafc6ee23393142e431fe44a61279))
* **registry:** bound optional npm enrichment ([554994c](https://github.com/maxgfr/webindex/commit/554994cccd8db594ec925b54b2577beea4a752ca))
* **registry:** handle escaped npm suffix boundaries ([e4ea967](https://github.com/maxgfr/webindex/commit/e4ea967b44063d7ba0e67579c0d8811a4d637bc3))
* **registry:** parse npm time suffix linearly ([6f09667](https://github.com/maxgfr/webindex/commit/6f09667aa61dca18935dc6bc7970462aa556a09b))
* **registry:** preserve npm publication metadata ([4aa2c27](https://github.com/maxgfr/webindex/commit/4aa2c27ecea93b6ccd7ad471c3c8bf1eaa34da29))
* **registry:** use compact npm version documents ([12ef6c3](https://github.com/maxgfr/webindex/commit/12ef6c3df3651225679399af388c1a1c6a15f22f))


### Performance Improvements

* **registry:** reuse npm packument timestamps ([005a66a](https://github.com/maxgfr/webindex/commit/005a66ad439e12d0b806e9cf6f9ceb00e0e616cb))

## [1.18.8](https://github.com/maxgfr/webindex/compare/v1.18.7...v1.18.8) (2026-09-02)


### Bug Fixes

* **crawl:** do not judge or probe a URL the page budget will never reach ([7a4f45f](https://github.com/maxgfr/webindex/commit/7a4f45f4047bd107368c80d07e43cdd6d50365e6))
* **crawl:** stream onPage in frontier order, and say what maxPages counts ([acf3a18](https://github.com/maxgfr/webindex/commit/acf3a184e8f2fb2cb417acd192ab97a99cee2150))
* **fetch:** never hand on a truncated document, and let a body of exactly the cap through ([ba2b5bb](https://github.com/maxgfr/webindex/commit/ba2b5bb7ba3d7d5955759e3d9805cf50c6c38467))
* **mcp:** make the in-flight ceiling hold across concurrent stdio batches ([fb80f71](https://github.com/maxgfr/webindex/commit/fb80f712024f7874deccc89fc4ad686afce8fd5f))
* **rank:** stop hammingDistance silently dropping bits above 64 ([a200c19](https://github.com/maxgfr/webindex/commit/a200c1992af428f2400f15f64ae336bb7103e72f))

## [1.18.7](https://github.com/maxgfr/webindex/compare/v1.18.6...v1.18.7) (2026-09-02)


### Bug Fixes

* **cache:** write entries atomically, mkdir once per directory ([d2d3370](https://github.com/maxgfr/webindex/commit/d2d3370128d23b6e73760ff1067f946049c5f20a))
* **crawl:** read robots.txt per origin, fetch each depth as a concurrent wave ([fe6a3d7](https://github.com/maxgfr/webindex/commit/fe6a3d72fafe97403b65c01387f5ed6dfa95b287))
* **fetch:** cap httpJson responses like httpGet ([1105e5a](https://github.com/maxgfr/webindex/commit/1105e5ae26894f95345be59699a99a2724e4bcbf))
* **fetch:** download a content-type-only PDF or document once, not twice ([d46b486](https://github.com/maxgfr/webindex/commit/d46b486a0c1cfb1a325a946e5a11af8f03513184))
* **mcp:** keep a stdio batch under the in-flight ceiling ([38a78c6](https://github.com/maxgfr/webindex/commit/38a78c623a8c535c66f021e0d921116d4b2f251e))


### Performance Improvements

* **charset:** decode Windows-1252 in one native pass ([be4b8b6](https://github.com/maxgfr/webindex/commit/be4b8b66cd238f550ad4aef51a86333b519b5dd6))
* **pdf:** probe the OCR binaries once per process ([19ccacd](https://github.com/maxgfr/webindex/commit/19ccacd4f14421f29b592d0ac0cc3efa668f5e66))
* **rank:** hash simhash and fnv1a64 on 32-bit lanes, not BigInt ([d3d57f6](https://github.com/maxgfr/webindex/commit/d3d57f684419a9e1f3a8be836a45437946972776))
* **vector:** score each document once in hybridSearch, overlap the embed call ([8a53ed5](https://github.com/maxgfr/webindex/commit/8a53ed5ceed2a531ed27d00f26b8c693c3f95eb6))

## [1.18.6](https://github.com/maxgfr/webindex/compare/v1.18.5...v1.18.6) (2026-08-31)


### Bug Fixes

* cache service probes per endpoint ([43eb56c](https://github.com/maxgfr/webindex/commit/43eb56cfd8dee06a9926d9fda1521ae8ffcd0d05))

## [1.18.5](https://github.com/maxgfr/webindex/compare/v1.18.4...v1.18.5) (2026-08-31)


### Bug Fixes

* harden feed parsing and refresh toolchain ([1d34b49](https://github.com/maxgfr/webindex/commit/1d34b49760087ce0a1c9fdd295c84f196ef11ee7))

## [1.18.4](https://github.com/maxgfr/webindex/compare/v1.18.3...v1.18.4) (2026-08-25)


### Bug Fixes

* make webindex compatible with Codex ([66d5cd8](https://github.com/maxgfr/webindex/commit/66d5cd85e1ddfefe93538eb6009ed70d05648653))

## [1.18.3](https://github.com/maxgfr/webindex/compare/v1.18.2...v1.18.3) (2026-08-21)


### Bug Fixes

* **engines:** results decide — never call a page blocked when it parsed hits ([861dcbb](https://github.com/maxgfr/webindex/commit/861dcbb509112cbc23af2fe0ee3567418ca6e846))

## [1.18.2](https://github.com/maxgfr/webindex/compare/v1.18.1...v1.18.2) (2026-08-21)


### Bug Fixes

* **engines:** an engine that refuses to answer is not an empty web ([99fb4f9](https://github.com/maxgfr/webindex/commit/99fb4f919198c5bb8e25753f0308523bfe3bddaf))

## [1.18.1](https://github.com/maxgfr/webindex/compare/v1.18.0...v1.18.1) (2026-08-10)


### Bug Fixes

* **cite:** read a decimal comma as a decimal point, not a group separator ([fe88e60](https://github.com/maxgfr/webindex/commit/fe88e608f2bab6960dfbb7a1121efbb97ba259c9))
* **cli:** exit 2 on a missing required argument, and let the skill gate read a Set ([19d5703](https://github.com/maxgfr/webindex/commit/19d5703b367ef04eedc18840a02260e2010755a8))

# [1.18.0](https://github.com/maxgfr/webindex/compare/v1.17.0...v1.18.0) (2026-08-10)


### Features

* **orchestrate:** a phase can name its own agent options ([88fb2dc](https://github.com/maxgfr/webindex/commit/88fb2dce69bdc937c997591517d538f32aab1c0a))

# [1.17.0](https://github.com/maxgfr/webindex/compare/v1.16.0...v1.17.0) (2026-08-10)


### Features

* **orchestrate:** let a caller paste constants into the emitted workflow ([bffc3bc](https://github.com/maxgfr/webindex/commit/bffc3bca28b0f5108c49a1cd6ec2728f390af81d))

# [1.16.0](https://github.com/maxgfr/webindex/compare/v1.15.2...v1.16.0) (2026-08-10)


### Features

* **orchestrate:** a phase's ids get the run, not only the worklist ([af23403](https://github.com/maxgfr/webindex/commit/af23403ac2422b00016596caee09905db8c63f9b))

## [1.15.2](https://github.com/maxgfr/webindex/compare/v1.15.1...v1.15.2) (2026-08-10)


### Bug Fixes

* **embed:** cosine refuses what it cannot honestly answer ([29259ff](https://github.com/maxgfr/webindex/commit/29259ffa5be69cdc8abf6e27747108318afae32c))

## [1.15.1](https://github.com/maxgfr/webindex/compare/v1.15.0...v1.15.1) (2026-08-10)


### Bug Fixes

* **orchestrate:** refuse a run directory that does not exist ([7a54c66](https://github.com/maxgfr/webindex/commit/7a54c6627112514ea9b82e1043bec175181102d8))

# [1.15.0](https://github.com/maxgfr/webindex/compare/v1.14.0...v1.15.0) (2026-08-10)


### Bug Fixes

* **skillkit:** keep the dev-time toolchain out of the vendored bundle ([2d16118](https://github.com/maxgfr/webindex/commit/2d161189f01f69ea3138685c9690b0e8756e06a4))


### Features

* **changed,tables:** answer "did this change", and stop flattening tables ([fa207d9](https://github.com/maxgfr/webindex/commit/fa207d9445ba5d00dd25cfaaa9de90a83d8b7864))
* **cite:** the mechanics of reading citations, never the verdict ([9605ff9](https://github.com/maxgfr/webindex/commit/9605ff942c14454e9b6955d793aef84d11f69612))
* **cli,mcp:** surface the new layers, and keep the engine out of the pool ([76efb3d](https://github.com/maxgfr/webindex/commit/76efb3d358894368d7c1be8c5603949f6a559e05))
* **crawl:** apply the Crawl-delay, and walk a site on purpose ([660aec4](https://github.com/maxgfr/webindex/commit/660aec4986f0e3214de98d8026708bcaa82a989c))
* **embed,vector:** reach the semantic stack this package already ships ([7ae4152](https://github.com/maxgfr/webindex/commit/7ae4152f3c43179f3f3f482053bcdea3c435e827))
* **orchestrate:** one emitter for the fan-out eight skills each rewrote ([a6f02e0](https://github.com/maxgfr/webindex/commit/a6f02e09d6bea891c6552c215daaabe4ead582c9))
* **run,cli:** a run directory and a validating command-line harness ([b9a6b79](https://github.com/maxgfr/webindex/commit/b9a6b79c9157133964ac18634b478fdd721c17f4))
* **skill:** the packaging toolchain, as commands instead of copied scripts ([3a35bde](https://github.com/maxgfr/webindex/commit/3a35bdea6aeef22c67f1f8b3388093d1d402e3df))

# [1.14.0](https://github.com/maxgfr/webindex/compare/v1.13.1...v1.14.0) (2026-08-09)


### Features

* **engine:** take the last 53 forks out of the consuming skills ([977bde7](https://github.com/maxgfr/webindex/commit/977bde77c049aa13e9ee669522e1414ef04458c8))

## [1.13.1](https://github.com/maxgfr/webindex/compare/v1.13.0...v1.13.1) (2026-08-09)


### Bug Fixes

* **charset:** decode Windows-1252 from a table, not from the runtime ([680070d](https://github.com/maxgfr/webindex/commit/680070d599193a25f7645a95469272a27732e011))

# [1.13.0](https://github.com/maxgfr/webindex/compare/v1.12.1...v1.13.0) (2026-08-09)


### Bug Fixes

* **cli:** route every stack service the engine declares ([e0be326](https://github.com/maxgfr/webindex/commit/e0be3268f0347d27b24a6ed921c434d7982535d3))
* **test:** stop the OCR stub writing files named --help and --version ([d0bfe42](https://github.com/maxgfr/webindex/commit/d0bfe427feb7bb4166475d4ccdfaa197feb85296))


### Features

* **cli,mcp:** surface every layer, and gate the docs against the code ([bbccd03](https://github.com/maxgfr/webindex/commit/bbccd0327d38df961fdd65d7fc047f730253d86f))
* **engines:** keyless web engines, and a discovery cascade ([479ad63](https://github.com/maxgfr/webindex/commit/479ad639ea6e2e3cc54a8cd2ef3ebcfa8e13ced9))
* **fetch,cache:** stream the byte cap, revalidate, and decode what was sent ([67983f3](https://github.com/maxgfr/webindex/commit/67983f342d649aefb0c6ec31dce994063faa9a3a))
* **forge:** forges, package registries, and repository refs ([0993f89](https://github.com/maxgfr/webindex/commit/0993f897145e81ac841030ebceb2905d793846cd))
* **rank:** fusion, BM25F, near-duplicate collapse and diversification ([177f142](https://github.com/maxgfr/webindex/commit/177f142cb03d1f401bad6c36916680b817b94df6))
* **web:** robots.txt, sitemaps, feeds and structured metadata ([e41bb6a](https://github.com/maxgfr/webindex/commit/e41bb6aa44651224b42c90943905339095e3fdc2))

## [1.12.1](https://github.com/maxgfr/webindex/compare/v1.12.0...v1.12.1) (2026-08-08)


### Bug Fixes

* **stack:** materialise the compose under <PREFIX>_CACHE_DIR ([9609b0f](https://github.com/maxgfr/webindex/commit/9609b0f78dbdc4e0a8b2b535f06b2a3d8b1905c0))

# [1.12.0](https://github.com/maxgfr/webindex/compare/v1.11.1...v1.12.0) (2026-08-08)


### Features

* **stack:** fold several services into one compose call ([b25a26e](https://github.com/maxgfr/webindex/commit/b25a26eeca53df1d0eb510a3831146e43ab8ea95))

## [1.11.1](https://github.com/maxgfr/webindex/compare/v1.11.0...v1.11.1) (2026-08-08)


### Bug Fixes

* **stack:** address the reader in the consumer's command, not the engine's ([2dbafae](https://github.com/maxgfr/webindex/commit/2dbafae1c6bdf906d69a800422931d8ca97820fe))

# [1.11.0](https://github.com/maxgfr/webindex/compare/v1.10.0...v1.11.0) (2026-08-08)


### Features

* **stack:** drive the containers as well as ship them ([0947790](https://github.com/maxgfr/webindex/commit/0947790f1c14c9dc242a8fe1f2905305d9065dcf))

# [1.10.0](https://github.com/maxgfr/webindex/compare/v1.9.0...v1.10.0) (2026-08-08)


### Features

* **search:** ask the local stack, not just start it ([7457a94](https://github.com/maxgfr/webindex/commit/7457a943d4cedf8716b544e94765131559adf312))

# [1.9.0](https://github.com/maxgfr/webindex/compare/v1.8.0...v1.9.0) (2026-08-08)


### Features

* **stack:** own the container stack, and document what the tool can do ([d61adec](https://github.com/maxgfr/webindex/commit/d61adec9f31ce9d5bece6e70084a1cf13b6c3079))

# [1.8.0](https://github.com/maxgfr/webindex/compare/v1.7.2...v1.8.0) (2026-08-08)


### Features

* add citability, provider URL shapes, locale and the run lock ([cef52e3](https://github.com/maxgfr/webindex/commit/cef52e318654ba36f5a12605e409aa71b33ebc26))

## [1.7.2](https://github.com/maxgfr/webindex/compare/v1.7.1...v1.7.2) (2026-08-08)


### Bug Fixes

* **build:** stop the CLI entry from gutting the vendored declarations ([080aef7](https://github.com/maxgfr/webindex/commit/080aef7c9f25863de984b84673986ca7e84f4fd1))

## [1.7.1](https://github.com/maxgfr/webindex/compare/v1.7.0...v1.7.1) (2026-08-08)


### Bug Fixes

* **release:** ship the CLI that was built, not the one from last time ([c715897](https://github.com/maxgfr/webindex/commit/c71589723ca363ad3acc4cf73e3ddb14ac3382e5))

# [1.7.0](https://github.com/maxgfr/webindex/compare/v1.6.0...v1.7.0) (2026-08-08)


### Features

* **cli:** ship a webindex command and an MCP server ([1c3433d](https://github.com/maxgfr/webindex/commit/1c3433de4d16f789130d9d8a3cbfe11febcb27bf))

# [1.6.0](https://github.com/maxgfr/webindex/compare/v1.5.0...v1.6.0) (2026-08-08)


### Features

* **text:** expose the matcher's patterns and canonicalOf ([10caaf1](https://github.com/maxgfr/webindex/commit/10caaf1a1008f22774a7a96e71266cb45b7d3462))

# [1.5.0](https://github.com/maxgfr/webindex/compare/v1.4.0...v1.5.0) (2026-08-08)


### Features

* **text:** add matcherFromTokens, the empty-query fallback ([0c104e1](https://github.com/maxgfr/webindex/commit/0c104e1271e0dca7113070414270bb0a769b0de2))

# [1.4.0](https://github.com/maxgfr/webindex/compare/v1.3.0...v1.4.0) (2026-08-08)


### Features

* **text:** let a consumer extend the stopword list, and prove the engine stands alone ([dee6c5a](https://github.com/maxgfr/webindex/commit/dee6c5a296e8b12185b184a2db43c30ad0305cc9))

# [1.3.0](https://github.com/maxgfr/webindex/compare/v1.2.0...v1.3.0) (2026-08-07)


### Features

* **text:** export isStopword, the vocabulary two scorers must share ([1ce065e](https://github.com/maxgfr/webindex/commit/1ce065e8539147e3a0fcbd544134ed570a599baa))

# [1.2.0](https://github.com/maxgfr/webindex/compare/v1.1.0...v1.2.0) (2026-08-07)


### Features

* **mcp:** move the MCP transport in, behind a skill adapter ([c8b533f](https://github.com/maxgfr/webindex/commit/c8b533f35e7a6623cb873bec089f331989b395ea))

# [1.1.0](https://github.com/maxgfr/webindex/compare/v1.0.0...v1.1.0) (2026-08-07)


### Features

* **fetch:** move the HTTP, extraction, Firecrawl and cache layer in ([2be403c](https://github.com/maxgfr/webindex/commit/2be403cf332d0e79380834cda3507ad9e530f15b))

# 1.0.0 (2026-08-07)


### Features

* **pdf,doc:** move the PDF and office-document extraction ladders in ([1e10865](https://github.com/maxgfr/webindex/commit/1e108652b1f801063b2d1649435925d839005c4f))
* vendorable zero-dep engine scaffold with brand injection ([c064b95](https://github.com/maxgfr/webindex/commit/c064b955c6594d127a345e7625f16f57b1356bb7))
