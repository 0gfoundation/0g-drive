# 0GDrive user guide

0GDrive is a personal drive — folders, uploads, previews, sharing, trash — that keeps your files on **0G Storage**, a decentralized storage network, instead of a company's servers. Your wallet is your key to the drive, and your **0G Storage account** (signed in with an emailed code) keeps your files and pays for their space: there is no 0GDrive account, no password database and no 0GDrive server holding your files. Everything is **encrypted in your browser before it leaves your device**.

This guide explains how to use each feature and what happens underneath. For the design reasoning see `docs/decisions.md`; for the code, `core/src` (storage, encryption, keys) and `web/src/App.tsx` (the app).

0GDrive runs on **0G Storage V2** (release v0.2.0, December 2026). That release replaced the testnet: drives made before it (and before V2) don't open in this version; a drive starts separate and empty.

## Getting started

1. **Have a wallet.** 0GDrive works with an Ethereum-style browser wallet extension such as MetaMask, Rabby, OKX Wallet or Coinbase Wallet (a Ledger or Trezor works through one of these), or with a wallet app on your phone through **WalletConnect**: choose WalletConnect and scan the QR code with the app (MetaMask, Trust, Binance, Bitget…). Each approval then pops up on your phone.
2. **Connect wallet** (top right, or **Get started** on the welcome screen). With more than one choice (several extensions, or an extension and WalletConnect), choose in the "Choose a wallet" list (the last one you used is at the top). Your drive belongs to the account, not to the wallet app: the same account opens it in any of them. The app then switches the wallet to the 0G network it runs on (currently the **0G Galileo testnet**, chain ID 16602); approve the switch if asked.

   Once connected, the app reconnects by itself next time, without a prompt, as long as the wallet still allows this site. The **⌄** next to your address opens **Switch wallet or account** (pick another wallet app, or another account in yours) and **Disconnect** (this device stops reconnecting until you click Connect again). Switching accounts inside your wallet works too: the app starts over in the new account.
3. **Sign in to 0G Storage.** The banner asks for your email: click **Email me a code**, type the code from the email, then **Continue**. Your files are kept by your account at 0G — the same account in every 0G app — which pays for the space they take. Your wallet needs no 0G: nothing in the drive sends a transaction.

   Your account needs funds before the drive can be created. Until it has them, the start screen says **Your 0G Storage account has no funds yet**, shows the **account id** (with **Copy**) and **Add funds**, and **Create my drive** waits. **Add funds** takes an amount in dollars ($0.50 to $10,000) and opens Stripe's card page in a new tab: pay there, come back, and the drive sees the payment by itself (Stripe returns you to 0G's console page; you can close that tab). On the testnet you can also send the account id to your 0G contact, who funds it. Once the account has funds, **Create my drive** comes back.
4. **Create your drive.** If the account has no drive yet, the banner says "Create your drive." Click **Create my drive**. A random *drive key* is generated in your browser, its storage key is registered with your 0G Storage account, then your wallet asks for:
   - **2 signatures of the same message** — the recovery signature. The app checks that your wallet signs it the same way both times: on a new device, that signature is what unlocks your drive.
   - **1 signature linking your wallet to your drive**, so the app can tell your drive from anyone else's.

   Recovery is on from the start; there is nothing else to set up. If setup stops halfway (a closed wallet window, or an account not funded yet), the banner says **Finish setup**: it uses the same drive key.

   **If your wallet gives a different signature each time** (some smart-contract, passkey, MPC and social-login wallets), the app says so after the first two signatures and offers **Set up with a recovery password instead**: type a password twice (at least 12 characters), then 1 signature. Such a drive opens on another device only with that password or the key file — the app offers the key file as soon as setup ends. A smart-contract wallet that isn't deployed yet is refused before the drive is saved: make one transaction from it first, or use another wallet.

If your account already has this wallet's drive, the banner says "This wallet has a drive on 0G." — click **Restore my drive** and sign once (or use the recovery password, or import the key file). One account holds one drive: if it has another wallet's, the banner says so — connect that wallet, or sign in with another email.

## What it costs, and what asks your wallet

Your drive has its own **storage key**, derived from your drive key and registered with your 0G Storage account. It signs every upload and change itself, in your browser, and the account pays for the space. So after setup, **using the drive asks your wallet for nothing**: no prompt per upload, folder or rename.

| Action | Wallet prompts |
|---|---|
| Create your drive | 3 signatures, no transaction (after an email sign-in) |
| Upload files, new folder, rename, move, trash, restore, delete forever, empty trash, organize moves | nothing |
| Set or change the recovery password | nothing |
| Restore your drive on a new device | an email sign-in, then 1 signature (or the password, or the key file), no transaction |
| Create a share link | nothing |
| Browse, preview, download, search | nothing |

**Your 0G Storage account** shows in the sidebar's **Storage** section: **Active** when it can store files, **Stopped** with the reason when it can't (not funded yet, say), and **Copy account id**; its **Funds** row has **Add funds**, to pay by card (the same as before setup; it asks you to sign in with your email first when you haven't this visit, and only the drive's own account's email is accepted). Its **Balance** row shows what's left, what's owed, and how long it lasts at today's use, in the warning colour when it's owed or lasts under a week; folded, the section's heading shows it too (Active · $4.82). It appears after you sign in with your email once: the drive then registers a read-only key on your account, derived from your drive key, that can read the account (its balance and spend) and nothing else, and reads the balance with it from then on, every minute, signed in or not. You can revoke that key at 0G; the next sign-in registers a new one. The account pays in USD: on testnet $0.0137 per TB-hour for each of the 5 copies kept (about $0.25 per GB a month), and an upload needs a balance covering a week of everything the account would then hold. While the account is stopped, a banner over the drive says why, with **Add funds** when funds are the way back (a spent budget says when it resets instead); **×** hides it until you open the drive again. Uploads are refused before anything is sent; an upload refused on the way fails with the reason in words. Keep it funded: an account whose balance stays negative for 2 hours (testnet) may have its files erased. **Delete forever** (from the trash) deletes the file from 0G Storage and stops its cost; replaced versions of your folder listings are deleted the same way.

## On a phone

Phone browsers have no wallet built in. Two ways in:

- **Connect your wallet app** (WalletConnect): you stay in Safari or Chrome. Pick your wallet app (**MetaMask**, **Trust Wallet**, **Binance Wallet**, **Bitget Wallet**, or copy the connection link into another one); it opens and asks you to connect; come back to the page. Later approvals (restoring your drive, say) work the same way: a bar says "Approve in …" with a button that opens the wallet app. To come back after approving, tap **◀ Safari** / **◀ Chrome** at the top left of the screen (iPhone) or use the app switcher; your page is where you left it.
- **Open 0GDrive in a wallet app's own browser**: **MetaMask**, **Trust Wallet**, **OKX Wallet** or **Coinbase Wallet** (or copy the link and open it in another wallet's browser).

With the second way, the wallet app's browser is separate from your phone's browser: your drive opens there as on a new device (connect, then restore it with your wallet or recovery password). Some wallet apps lock or close their browser when you switch apps; you'll then reconnect when you come back.

## Uploading files

- Drop files on the upload zone ("Drop files here or click to upload"; on phones "Tap to upload files"), or click it to pick files. Files go into the folder you are viewing.
- **No wallet prompt.** Each file is encrypted on your device and sent to 0G Storage, two at a time; then the folder's listing is saved, so the whole drop appears at once.
- The **Uploads** list shows each file's state: *queued → preparing → hashing & encrypting / storing segments (with %) → saving to your drive → in your drive ✓*. A connection that drops mid-file is resumed from where it stopped.
- If your 0G Storage account is stopped (not funded, say), uploads are refused before anything is sent, with the reason; a file refused during its upload fails with the reason in words (e.g. "Your 0G Storage account has no funds for this yet").
- You can keep dropping files while an upload runs; they queue and go up next.
- **A name that's already in the folder** (ignoring upper/lower case, including files still uploading there, or the same name twice in one drop): you're asked first, with a name field for each such file, filled in with “name (1).ext”. **Upload with these names** uploads them under the names in the fields (edit any of them; a name already used there, or given to two files, is refused); **Replace** moves the file already there to the trash (you can restore it) in the same change; **Skip** uploads only the other files; **Cancel** uploads nothing. Two files in a folder never share a name.
- If some files fail, the others are still added; each failed one shows ✗ with the reason. Keep your local copy and try again.

Every file gets its own random key; the file is encrypted with it before upload, and that key is stored (locked under your drive key) in the folder's listing.

## Folders, trash and sync

- **+ New folder** creates a folder in the current folder (no wallet prompt). The sidebar shows the folder tree; click a folder to open it, the arrow to expand it. A folder that holds only one subfolder and no files shares a row with it (“Spark / consensus”); click a name in the row to open that folder. A longer row shows two names — the folder you have open, if it's in the row, and the last — with **…** for the rest (“… / transformer / inference”); click **…** to unfold the row into a row per folder. Past four levels the tree stops indenting further and shows a thin bar for each level deeper instead, so names keep their room. A folder's rename, move and trash buttons appear at the end of its row while you point at it (on a phone, on a line under the open folder's row), so names keep their room. In a shared row they act on the folder you have open, or the last one in the row.
- **Deep paths**: the bar above the files shows “My drive / … / ” and the last two folders; click **…** to see the whole path.
- **Subfolders show above the files** of the folder you're in, in the list (with how many folders and files each holds) and as tiles in grid view; click one to open it. Each has the same rename, move and trash buttons.
- **Rename** (pencil icon on a file) changes its name, with no wallet prompt. The file itself isn't re-uploaded: names live only in your folder's encrypted listing. A name already used in the folder (ignoring upper/lower case), an empty name or one containing “/” is refused. Changing the extension doesn't change how 0GDrive opens the file. With on-device AI on, the file's search data is updated for the new name. Share links you already sent keep showing the old name, and still work.
- **Rename a folder** with the pencil next to it in the folder list on the left (on a phone, open the ☰ menu). However much is inside, nothing is re-uploaded, and its files and subfolders stay where they are. A name another folder beside it already has (ignoring upper/lower case), an empty name or one containing “/” is refused. If you have the folder open, you stay in it under its new name.
- **Move files or folders** with "Move to…": the arrow-folder icon on a file or on a folder in the left list, or "Move to…" when you've selected several files. Pick where they go, or make a new folder right there with "+ New folder in …". Nothing is re-uploaded (a new folder made there is created in the same change); a moved folder keeps everything inside it. A name already used where you're moving to (ignoring upper/lower case) is refused, and a folder can't go into itself. If you have the moved folder open, you stay in it at its new place.
- **Select files** with their checkboxes; **Select all** (the box at the top of the list, or above the tiles in grid view) picks every file in the folder, and clicking it again clears them. A dash in it means only some are selected.
- **Move to trash** (trash icon on a file, or select several and **Trash selected**). Folders can be moved to trash from the tree.
- **Trash** (sidebar): the restore button (↺) puts a file back where it was. If its folder has a file of the same name by then, the restored one is named “name (1).ext” and Activity says so. The × button is **Delete forever**: after you confirm, the file is deleted from 0G Storage (its rent stops) and share links to it stop working. Select several for **Restore selected** or **Delete forever**, or use **Empty trash** for everything in it.
- **Files stay in the trash for 30 days**, then they're deleted forever (each shows its days left). Until then a file in the trash keeps its rent. Anyone who downloaded the encrypted file before, or holds a link with its key, may still have a copy.
- **Leftovers are cleaned up.** About once a day, after your drive opens, the app looks for files that this browser stored for your drive and that nothing in your drive uses any more (a deletion that failed on the network, an upload that never finished) and deletes them, so they stop costing rent. Files from the last day are left alone (another device may still be finishing an upload). It never deletes anything else in your 0G Storage account: other drives' and other apps' files are left as they are.
- **A change is all or nothing.** Each change (an upload's listing, a rename, a move…) becomes visible in one step, when its new drive *root* is saved; until then nothing has changed. If the page closes before that, the change simply didn't happen: do it again. Two devices changing the drive at the same moment are merged.
- **Changes from your other devices show up by themselves**: while the drive is open and its tab visible, it checks 0G Storage every 30 seconds (and as soon as you come back to the tab) and updates the view in place, keeping the folder you have open (followed if it was renamed). It waits while something is running or a dialog is open. **⟳ Sync** checks right away.
- **List / Grid** toggle switches the file view; photos, videos and SVG images show thumbnails, and PDFs their first page (with a “PDF” badge in the grid). Other files show an icon for their type (PDF, document, spreadsheet, presentation, text, code, archive, audio, video, ebook, design, font, app); in the grid it also shows the extension, e.g. “PPTX”.

## Preview and download

File buttons show icons only; point at one to see its name. Click a file name to preview it (images, PDFs, text and code up to 2 MB, audio, video; files up to 100 MB), or use the download button (↓). Files are downloaded from storage nodes and decrypted in your browser. In Chrome on iPhone a download opens the share sheet (**Save to Files**, Photos, …); if it doesn't open by itself, tap **Save** on the note that the file is ready. Since 0G Storage v0.4.0 (December 2026) your files are private to your 0G Storage account: every read, previews and thumbnails included, comes from 0G's **hot storage** nodes on a ticket your drive's key signs (no wallet prompt), and is paid by your account, $0.05 per GB downloaded on testnet. When the account can't pay (out of funds, stopped), files can't be opened until it can. Big uploads are cached on a hot node right away, so their first preview is fast too. An HTML file opens as the page it shows (**Source** shows its text): safely — its scripts don’t run, links don’t open and nothing is loaded from the internet. A Markdown file (`.md`) opens formatted — headings, lists, tables, code — under the same rules (images from the internet show as their description); **Source** shows its text. PDFs open as scrollable canvas pages with a page counter on desktop as well as phones and tablets; for zoom or search, download the file. Previewed files are kept on this device **still encrypted**, so the next preview is instant. Thumbnails made by the browser are kept on this device (unencrypted, never uploaded) for speed; clearing the site's data removes them.

## Sharing

Click the share button on a file, choose how long the link works (**1 day**, 3 days or 7 days; 7 is 0G's most), then **Create link**: anyone with the link can download and decrypt that one file until then. The file's key and a signed permission to read it ride in the part of the URL after `#`, which browsers never send to a server. Treat the link like the file itself. Works for anyone, no wallet needed. Your 0G Storage account pays for each download through the link.

Creating a link stores nothing and needs no approval. A sent link can't be withdrawn on its own (the recipient may already have the file); it ends on its date, and **Delete forever** makes it stop working sooner. Links made before 0G Storage v0.4.0 (17 December 2026) carry no permission and no longer open: make a new one.

Sharing to a wallet address (a link only that wallet can open) is off for now: since Storage v0.2.0, the app can't look up someone else's drive from their address.

## Sidebar sections

The sidebar's **Storage**, **Security** and **On-device AI** sections fold: click a heading (or press Enter on it) to fold or unfold it. A folded heading still shows the gist — whether your storage account is active, what Security lacks (e.g. “Password not set”, or “All set”), whether on-device AI is on — and this browser remembers which you folded. When the assistant points at something inside a folded section, the section opens first.

## Storage account

The **Storage** section at the top of the sidebar shows your 0G Storage account's standing: **Active**, or **Stopped** with the reason (`no_funds`: not funded yet or spent; a budget spent; …), or **Not set up** while the drive's key isn't registered. **Copy account id** copies the id to send 0G for funding; **Add funds** (the **Funds** row) pays by card through 0G Pay and Stripe. The **Balance** row shows the account's balance once you've signed in by email (a one-time step: see above). The standing and your wallet's balance are read again every 30 seconds while the page is open.

## Security: recovery, password, key file

The **Security** section of the sidebar shows:

| Row | Meaning | Action |
|---|---|---|
| **Recovery** | Your drive key, locked to your wallet's recovery signature and kept with your drive on 0G Storage. On a new device: connect wallet → sign in by email → **Restore my drive** → sign once. **Password only** for a drive set up with a recovery password instead. | — (on from setup) |
| **Password** | A second lock on the drive key, for when you lose the wallet: it opens the drive read-only (deleting allowed), after signing in with your email. | **Set** / **Change** (no wallet prompt) |
| **Key file** | A copy of your drive key to keep offline. | **Export** |

The locked copies of your drive key live in your drive's **card**: a small public record at the start of your drive's root file, with your wallet address, your drive's storage key, your wallet's linking signature and your share key. It's readable by any key of your 0G Storage account, so a new device signed in to it can find and unlock your drive; without your wallet's signature, the password or the key file, it's only encrypted bytes.

### Recovery password

**Set** opens a dialog: type the password twice, at least 12 characters. Use several unrelated words — the locked copy is public, so anyone can try guessing offline, and **nobody can reset it for you**. Setting a new password replaces the old one (the old one stops working). It's saved with your drive, with no wallet prompt. "Set" shows again as "Change" after it's saved.

### Lost your wallet?

On the start screen (no wallet connected): **Lost access to your wallet? → Open your drive with its recovery password**. Sign in to 0G Storage with your email, then enter the drive's wallet address and the recovery password. The drive opens **read-only**: you can browse, preview, download and share files, and delete them (**Move to trash**, then **Delete forever** in the trash, or **Empty trash**), but not upload, move, rename or tag (that needs the wallet). Files in the trash are still paid for until they're deleted forever: the 30-day clean-up only runs on the drive's own device. **Delete everything…** in the read-only notice deletes every file your account stores, the drive included, and closes it; it says how many files and how much space first, and wants **DELETE** typed. The drive key is kept in memory only — nothing is saved on that device; **Exit** closes it. Export the key file from the sidebar if you want a copy. This works only if a password was set before the wallet was lost.

**No password?** Your account keeps paying for the files until they're deleted, wallet or not, but it can't charge more than you've added: top-ups are one-off card payments. To stop the cost, open the same panel, sign in with your email, and choose **Delete everything in this account** (no wallet or password needed). Without the drive key the files can't be read, so this can't save anything: it only deletes. Left alone, the files use up the balance, the account stops, and 0G may erase them (after 2 hours on testnet).

### Key file

**Export** downloads your drive key. Anyone with this file can read your whole drive — store it offline. To use it: on the start banner, "import an existing 0x… key" (new drive screen) or "advanced: import a key file" (restore screen).

### What if…

- *I lose my wallet, no password, no key file* — the drive cannot be opened. There is no reset: 0GDrive has no server that knows your keys.
- *Someone gets my key file / drive key* — they can read every file uploaded so far, permanently (the encrypted data is public and immutable).
- *I clear my browser data* — connect the wallet, sign in by email and **Restore my drive** (one signature), or use the recovery password or the key file.
- *I lose access to my email* — a device that still has your drive key keeps working. A new device needs the email sign-in to find the drive, or the key file.
- *My storage account runs out* — uploads are refused until it's funded again; fund it promptly, as an account whose balance stays negative may have its files erased (after 2 hours on testnet).

## Search and organize (on-device AI)

Sidebar → **On-device AI → Smart search & organize**. When on, AI models run **inside your browser** — no file content or query leaves your device. They download once (~250 MB; the text model comes from 0G Storage) when your drive opens; the photo part is only loaded into memory the first time you upload or search photos.

**On phones it starts off.** The models need about 600 MB of memory, and some phones and wallet apps' browsers close the page or fail to load them when it runs short. You can still turn it on; the app asks first. Search by file name works either way.

- **Search your drive — English and Chinese**: finds files by meaning, e.g. "猫" finds a cat photo named IMG_0001.jpg, "lease contract" finds a PDF named in Chinese. Names with accents (café, José) work too; text in other languages (Japanese, Korean, Russian…) is matched by file name and exact words only. Matches names, text excerpts and photo content.
- What a file is about is what's indexed: for a paper its title and abstract, not its authors and affiliations; for other text, its content without greetings, signatures, attendee lists or license headers (the file's opening is still shown in results, and searching an author's name still finds their papers). The whole file is read too: up to 10 short passages spread across it (a PDF's first 30 pages, a text file's first 256 KB; references, tables and equations left out), so a long report or paper is found by what's inside it and grouped with files on the same subject, not just by its opening. Files indexed before this was so are indexed again in the background, the same way files without an index are.
- New uploads are indexed automatically. Files without an index (uploaded with smart search off, before the models were ready, or from another device) are found and indexed **in the background**, anywhere in the drive, one at a time while you're not uploading or previewing. The sidebar shows "N files to index for search" while it works; search on this device uses them straight away.
- Those entries are saved in your drive (for your other devices) with **your next change** — an upload, rename, move or new folder. To save them right away, use **Save** next to "N indexed on this device" in the sidebar (no wallet prompt).
- "N indexed by name only": files whose content couldn't be read (or has no text, like a scanned PDF); search matches their names.
- **✨ Suggest organization** proposes moving files to better-matching folders; the moves you pick are made in one change, with no wallet prompt.
- When off, search matches file names only.

## Tags

Sidebar → **Tags** shows your files by tag, from every folder. A file can have several: a paper can be in **PDFs**, **Research papers** and a tag of yours.

- **Auto tags** — Finance, Work, Research papers, Contracts & legal, Travel, Health, Study, Recipes, and for photos Screenshots, People, Pets & animals, Food, Nature & places. Found by the on-device AI from what search already knows about each file (with smart search on); a file gets at most two, and one it isn't sure about gets none rather than a wrong one. A file known by its name alone (too big to read, or no text in it) needs a clear name.
- **File types** — Photos, Videos, Audio, PDFs, Documents, Spreadsheets, Presentations, Code, Archives. By file name and type, smart search on or off.
- **Your tags** — **New tag** and give it a name, e.g. *Blockchain*: files that fit the name get it (smart search on). To tag files by hand, select them in a folder and use **Add tag** (an auto tag works too). **Remove** (−) in a tag's list takes it off a file, an auto tag or your own. Rename or delete your tags from their list; deleting one leaves its files where they are.

- **Suggest tags** (next to New tag, with smart search on) looks for groups of files close in meaning that no tag holds yet — e.g. your papers on LLM agents — and shows each with its files and a name it guessed from their words. Names are rough ("Model agents · llm agents") and come from what the files are about, not who wrote them: author lists (words that read like a person's name), greetings and signatures, license headers, emails, IDs and dates are left out; when no word clearly fits, the box is empty ("Name this group"). Edit one, then **Keep** it to make it one of your tags, on those files, or **Dismiss** it. Nothing is saved until you keep one. It groups files whose text was read (not photos, not files known by name alone), 3 or more at a time. A tag you kept from a suggestion **grows**: a new file whose nearest files mostly have it gets it by itself (removed by hand, it stays off). After you upload, new or grown groups show as **N new** next to Tags in the sidebar and on Suggest tags.

Tap a tag to see its files, each with the folder it's in and why it has the tag: **Tagged by you** (by hand, or with a suggestion you kept), **Similar to its files** (grew into a tag you kept from a suggestion), **Fits the name** (your tag's name matches what the file is about), or for an auto tag **Found in its text**, **Found in the photo** or **Found by its file name**. If one doesn't belong, **Remove** (−) takes the tag off, and it stays off. In a folder, **Group by tag** (next to its name) shows its files in sections — each file once, under one of your tags, else its auto tag, else its type — in the list and the grid; this browser remembers it.

What you make by hand — your tags and the files tagged or untagged — is saved in your drive, encrypted like the rest (no wallet prompt), so your other devices see it. The grouping itself is worked out on each device and never stored.

## Assistant (this help panel)

The assistant answers questions about 0GDrive and 0G. It runs in a separate, isolated part of the page: it **cannot see your files, file names, keys, or wallet address** — only on/off facts such as "recovery is on" or "no recovery password" — and it never asks for passwords or keys. It uses your own 0G Private Computer API key (create one at https://pc.0g.ai → Dashboard → API Keys), stored only in the assistant's part of this browser (on iPhones and in Safari, asked again if you haven't used the assistant for a week); you pay 0G directly per question — usually 0.05–0.25 0G (a few US cents), shown under each answer. Questions go to the GLM-5.3 model running in a secure enclave (TEE) via the 0G Router. Open it with **Ask** (bottom right; on phones the round button). It can point at controls on the page: the control pulses. Answers link to their sources; check them, answers can be wrong.

## How it works underneath

- **0G Storage V2** stores files through a relayer (`https://galileo-storage-v2-relayer.0g.ai` on testnet): each upload is signed by your drive's storage key (an EIP-712 statement, in your browser), sent in parts, and identified by its *data hash*. The key is registered with your account at the **0G account service** (signed in by an emailed code, through the drive's own relay, `/_account`, as that service doesn't answer web pages directly); the account owns the files and pays for them. Deleting a file stops its cost.
- **Drive structure** lives in small encrypted *listing* files: one for the folder list, one per folder with its file records (name, size, data hash, the file's locked key, search entry), one for trash. A **root** file names the current version of every listing; each change uploads the new listings, then a new root, and the replaced ones are deleted one change later.
- **Finding your drive** needs no 0GDrive server. On a new device: the email sign-in registers a short-lived *session key* (an hour) with your account, which lists the account's files; the newest file starting with the root marker whose **card** is signed by your wallet is your drive's root, and the card holds the locked drive key. Unlock it (signature, password or key file), and the rest of the root decrypts. A device that already has your drive key lists the account with its storage key directly, with no sign-in.
- **Encryption**: per-file AES-256 keys; file keys locked under your drive key; the drive key locked under a key derived from a fixed wallet signature (HKDF) and optionally your password (PBKDF2, 600k rounds). The storage key is derived from the drive key, and the share key from the wallet signature; neither leads back to the key it came from.
- **Network**: 0G Galileo testnet (chain 16602, RPC https://evmrpc-testnet.0g.ai); storage on 0G Storage V2 (v0.2.0) through its testnet relayer; accounts at https://galileo-account-server.0g.ai.

## Troubleshooting

- **"Looking for your drive…" for long** — the app lists your 0G Storage account; slow or failed. If it says it couldn't check, use **Retry**. Never create a new drive while this is unknown.
- **No sign-in email** — check spam; **Use another email** goes back to the address field. A wrong or old code says so; too many tries asks you to wait a few minutes.
- **"Your 0G Storage account has run out of funds"** (the banner over the drive), **"…has no funds for this yet"**, or Storage says **Stopped (no_funds)** — **Add funds** (on the banner, or Storage in the sidebar) to pay by card, or on testnet send your account id (**Copy account id**) to your 0G contact; once funded, upload again (or **Finish setup**).
- **"This email's 0G Storage account has another wallet's drive"** — one account holds one drive: connect that wallet, or sign in with another email.
- **"Models failed to load (…)"** next to Smart search — the reason is in brackets (also in Activity). *Not enough memory on this device* is common on phones and in wallet apps' browsers: smart search needs about 1 GB there; search keeps matching file names. *Couldn't download the models* — check the connection and retry from the search box.
- **A change didn't happen** — the page closed before it was saved; do it again.
- **A file disappeared after refresh** — another device may have changed the drive; the view updates by itself within about 30 seconds, or click ⟳ Sync.
- **"0G Storage refused this upload (or delete): it no longer accepts how this version of 0G Drive signs it"** — 0G Storage changed; your key and files are fine. Reload the page; if it keeps happening, the app needs an update.
- **"The drive key on this device belongs to a different drive"** — restore this wallet's drive with the banner below it.
- **Phone: stuck at "Reconnecting…" / "Connecting…", or "WalletConnect didn't start"** — what WalletConnect saved in this browser can get stuck. Tap **Start a new connection** (it clears only that, not your drive), then connect your wallet app again. Adding `?debug=wc` to the address shows WalletConnect's log on the page, for a screenshot when reporting a problem.
- **A link says it's from the old network, or the file isn't found** — it was made before V2, or before Storage v0.2.0 replaced the testnet; that file is gone.
- **A link says it was made before 0G Storage made files private, or that it ended** — ask the sender for a new link.
- **"… files in your 0G Storage account couldn't be read just now"** — the drive couldn't read your account's files, so it can't tell whether your drive is there; it offers nothing until it can. Try again in a minute.
