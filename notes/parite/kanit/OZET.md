# Kanıt TSV özeti (FAB-5260, okuma için; TSV'ler okuma farkında yok)

Okuyucu: rapordaki sayılar bu özetle tutuyor mu? Kapı: `cd notes/parite/kanit && shasum -a 256 -c tsv.sha256`.
Üretim: raporun 'Testler', 'Duman denemesi' ve 'Gerçek kullanım' maddelerindeki komutlar (kullanim-cikti.tsv: `kanit/kullanim_olc.sh usage`).

## 20261215-keyflip-parite-komut-kayit.tsv
satır: 133, sha256: 255db17c21538dc76c1418155466fcbec720bb27093888ac95a5b50c00d9bef1

```
5: login	login,longtoken	A:login	-
7: list	core,usage	-	VS Code ve JetBrains eklentisi (runJson list)
22: droid	clisurfaces	-	-
27: launch-cmd	launcher,clisurfaces	-	-
29: claude-profiles	instances	-	-
33: state	kfstate	-	-
34: pace	pace,pacecli	L:pace.*	Claude Code eklentisi kancaları (pace hook)
41: resume	sessions	-	-
42: send	session,sessions	-	-
47: recall	recall,bm25,embed	-	-
48: conv	conversations,convindex,convexport,convwrites,cmd/convwrites,convaccounts,convmask	A:conv, F:conv-index manifest	keyflipd parçası conv-index, launchd com.keyflip.conv-index
54: codexbar	codexbar	-	-
68: pools	pools	L:pool.*, F:pools-history.jsonl	refresh daemon (saatlik pools watch)
77: link	links,shellhook	H	-
88: vault	vault	H	-
104: team	teampool	-	-
108: launcher	launcher	-	-
110: doctor	doctor,leakscan	-	-
123: reset	uninstall	A:reset	-
128: use	provider	A:provider, H	-
```

## 20261215-keyflip-parite-mcp.tsv
satır: 238, sha256: 6cd30c9c13bcd7461488efad1bb200005c8bbe99a45c867f59b3ddae9e2c8a13

```
1: araç	salt_okur	test_dosyası_sayısı	koşulan_testte_çağrıldı	belge_anma_sayısı	geçici_ev_denemesi
9: keyflip_backup_restore	hayır	0	hayır	0	-
11: keyflip_brain_propose	evet	0	hayır	3	-
21: keyflip_chains_tighten	hayır	2	hayır	9	-
44: keyflip_config_unset	hayır	0	hayır	0	-
58: keyflip_conv_status	evet	3	evet	4	-
65: keyflip_cost_prices_refresh	hayır	1	hayır	2	-
72: keyflip_doctor	evet	1	hayır	7	-
100: keyflip_import_env	hayır	0	hayır	3	-
126: keyflip_mcpreg_remove	hayır	1	hayır	2	-
141: keyflip_pii_scrub_text	evet	0	hayır	1	ok
144: keyflip_policy_list	evet	1	hayır	3	-
157: keyflip_proxy_explain	evet	1	hayır	2	-
162: keyflip_refresh	hayır	2	evet	5	-
171: keyflip_rules_emit	hayır	0	hayır	3	ok
205: keyflip_status	evet	6	evet	4	-
207: keyflip_surfaces	evet	1	hayır	3	-
213: keyflip_sync_pull	hayır	0	hayır	3	-
218: keyflip_team_members	evet	0	hayır	3	isError: ENOENT: no such file or directory, open 'undefined'
231: keyflip_transfer_relay_pull	hayır	0	hayır	2	-
```

## duman-cli.tsv
satır: 317, sha256: e2ae1cc04580264585fc6225fb58eb5702a744d05fbecc3fa0284ff0ac93d179

```
31: H-verify	verify --help	0	ok	266	bos
35: H-renew	renew --help	0	ok	258	bos
49: H-foreign	foreign --help	0	ok	256	bos
60: H-route	route --help	0	ok	216	bos
72: H-hook	hook --help	0	ok	495	bos
97: H-context	context --help	0	ok	305	bos
116: H-versioning	versioning --help	0	ok	254	bos
130: H-desktop	desktop --help	0	ok	324	bos
138: R-next	next --dry-run	1	ret	1747	bos
154: R-disable	disable nobody	1	ret	1665	bos
166: R-sessions	sessions --json	0	ok	236	bos
170: R-send	send nobody hello	1	ret	214	bos
189: R-cache	cache status --json	0	ok	274	bos
192: R-tier	tier --json	0	ok	225	bos
197: R-limit	limit status --json	0	ok	228	bos
208: R-export	export -	1	ret	228	bos
232: R-team	team members	1	ret	232	bos
234: R-panel	panel --export snapshot.html --anon	0	ok	282	bos
244: R-versioning	versioning	0	ok	465	bos
301: S-provider-off	provider off	0	ok	1522	tohumlu
```

## duman-mcp.tsv
satır: 195, sha256: 32e0480399534035578431217a1b4689c2e76432bf2254599572b9ab81b53b20

```
22: keyflip_foreign_export	path	ok	
39: keyflip_proxy_routes		ok	
58: keyflip_cost_status		ok	
60: keyflip_cost_by_project		ok	
69: keyflip_codexbar		ok	
73: keyflip_agents		ok	
81: keyflip_rules_show		ok	
91: keyflip_exceptions		ok	
96: keyflip_vault_status		ok	
99: keyflip_chains		ok	
108: keyflip_chatgpt_switch	account,dry_run,confirm	isError	no such ChatGPT/Codex account: 'nobody' (see `keyflip chatgpt list`)
117: keyflip_provider_add	name,confirm	isError	base_url or catalog_id is required
119: keyflip_conv_index	dry_run,confirm	ok	
130: keyflip_migrate_import	path,passphrase_file,confirm	ok	
142: keyflip_group_tag	account,groups,confirm	ok	
143: keyflip_group_untag	account,group,confirm	ok	
159: keyflip_sessions_attribute	apply,confirm	ok	
174: keyflip_context_decision_add	path,title,rationale,confirm	ok	
189: keyflip_provider_remove	name,confirm	ok	
195: keyflip_account_remove	name,force,confirm	ok	
```

## kullanim-cikti.tsv
satır: 98, sha256: 8bc29383ac4c0642187ca881192468e516e6e84c4b5b94cf2a96bb9b837e358f

```
2: ledger	7d	agent.summary	6
17: ledger	7d	job.stop	785
27: ledger	7d	runner.flag	364
31: ledger	7d	switch.swap	6
34: ledger	30d	agent.summary	11
35: ledger	30d	agent.tick	1275
39: ledger	30d	daemon.start	21
40: ledger	30d	daemon.stop	18
41: ledger	30d	desktop.switch	8
50: ledger	30d	job.wait	1196
55: ledger	30d	pace.pick	4625
62: ledger	30d	switch.request	9
67: log	7d	capture	1
70: log	7d	conv	2
73: log	7d	identity	1
77: log	7d	mcp	248
78: log	7d	oauth	2581
84: log	30d	chatgpt	1
88: log	30d	error	262
89: log	30d	identity	1
```

## test-sonuc.tsv
satır: 273, sha256: aff6f7321b86e12d035b543b36d92a97e8108088d8330604b1af211a938f6b3f

```
7: test/antigravity.test.js	geçti
18: test/autoswitch-surfaces.test.js	geçti
23: test/bigscope.test.js	geçti
74: test/cowork-audit.test.js	geçti
77: test/cursor.test.js	geçti
81: test/desktop-tug.test.js	geçti
92: test/failover-release-retry.test.js	geçti
94: test/failover.test.js	geçti
125: test/kiroapikey.test.js	geçti
126: test/lanfleet.test.js	geçti
129: test/leakscan.test.js	geçti
156: test/migrate-v3-review-qa.test.js	geçti
159: test/modelid.test.js	geçti
163: test/odometer.test.js	geçti
187: test/proxy.test.js	geçti
194: test/recall.test.js	geçti
204: test/review-fixes.test.js	geçti
207: test/runner-detach.test.js	geçti
211: test/runner-prio-reason.test.js	geçti
218: test/selfbin.test.js	geçti
```

