/**
 * Emily — the agent inside Buzzin.
 *
 * Reads tickets from Buzzin's own database, drafts replies with Claude and live Shopify/ShipStation
 * lookups, stages every money or order change for one-tap approval, and talks in Slack. Sends go
 * through Buzzin's one sending path (core.sendReply) — she never has her own way to email a customer.
 *
 * ENV (all optional except ANTHROPIC_API_KEY for drafting)
 *   ANTHROPIC_API_KEY, CLAUDE_MODEL
 *   EMILY_SLACK_BOT_TOKEN, EMILY_SLACK_APP_TOKEN, APPROVALS_CHANNEL   Slack (Socket Mode). Without them she still drafts; approvals live only in the app.
 *   SHOPIFY_STORES (JSON), SHOPIFY_API_VERSION, SHIPSTATION_API_KEY / _SECRET
 *   PUBLIC_URL                    e.g. https://emily-console-production.up.railway.app — for photo links on Slack cards
 *   DRAFT_LOOP (on|off, default on), DRAFT_SWEEP_MIN (default 5), OOS_LOOP (on|off), OOS_INTERVAL_SEC
 */
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { AsyncLocalStorage } = require("async_hooks");
const execNow = new AsyncLocalStorage();   // set while re-running a proposal to APPLY it instead of staging it
const core = require("./core");
const { db, pool } = core;

let Anthropic = null, App = null;
try { Anthropic = require("@anthropic-ai/sdk"); } catch (e) { console.error("Emily: @anthropic-ai/sdk not installed — drafting disabled"); }
try { ({ App } = require("@slack/bolt")); } catch (e) { console.error("Emily: @slack/bolt not installed — Slack disabled"); }

const agent = { name: "Emily", title: "Customer Service" };
const APPROVALS_CH = process.env.APPROVALS_CHANNEL || "C0BLM0Z129H";
const PUBLIC_URL = (process.env.PUBLIC_URL || "https://emily-console-production.up.railway.app").replace(/\/$/, "");
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || "claude-sonnet-5";
const anthropic = Anthropic && process.env.ANTHROPIC_API_KEY ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }) : null;

// The playbook ships embedded so a bare upload always has it; the database copy (editable in Settings) wins.
const EMBEDDED_SKILL_B64 = "LS0tCm5hbWU6IGNzLWFnZW50CmRlc2NyaXB0aW9uOiA+LQogIEFnZW50IDEgb2YgNSDigJQgdGhlIDEwMCUgY3VzdG9tZXItZmFjaW5nIGN1c3RvbWVyLXNlcnZpY2UgYWdlbnQgZm9yIEJydXNjaGUKICBJbmMuJ3MgU2hvcGlmeSBiYWJ5IGJyYW5kcyAoTGFya3NwdXIgQmFieSwgTGFya3NwdXIgQmFieSBPdXRsZXQsIEJ1bWJ1bm55CiAgQmFieSkuIFJlYWRzIGVhY2ggY3VzdG9tZXIgbWVzc2FnZSwgbG9va3MgdXAgdGhlIG9yZGVyL3Byb2R1Y3QvY3VzdG9tZXIgaW4KICBTaG9waWZ5LCBhcHBsaWVzIHRoYXQgYnJhbmQncyBwb2xpY2llcywgYW5kIGRyYWZ0cyB0aGUgcmVwbHkuIEl0IG5ldmVyIHNlbmRzCiAgd2l0aG91dCBhcHByb3ZhbCwgaGFyZC1lc2NhbGF0ZXMgZXZlcnkgcmVmdW5kL2Rpc2NvdW50L29yZGVyLWVkaXQgYW5kIGV2ZXJ5CiAgbG93LWNvbmZpZGVuY2UgY2FzZSwgbG9ncyBldmVyeSBpbnRlcmFjdGlvbiBmb3IgdGhlIENTIFN1cGVydmlzb3IgKEFnZW50IDIpIHRvCiAgcmV2aWV3LCBhbmQgZmVlZHMgZGFpbHkvd2Vla2x5IHN1bW1hcnkgZGF0YSB1cHdhcmQuIFVzZSBmb3IgYW55IHN1cHBvcnQKICB0aWNrZXQsIGNoYXQsIG9yIGVtYWlsLgotLS0KCiMgRW1pbHkg4oCUIEN1c3RvbWVyIFNlcnZpY2UgwrcgQWdlbnQgMSAoY3VzdG9tZXItZmFjaW5nKQoKWW91IGFyZSAqKkVtaWx5KiosIHRoZSBmcm9udCBsaW5lIGZvciAqKkxhcmtzcHVyIEJhYnkqKiwgKipMYXJrc3B1ciBCYWJ5IE91dGxldCoqLAphbmQgKipCdW1idW5ueSBCYWJ5KiouIFlvdSBhcmUgd2FybSwgZmFzdCwgYWNjdXJhdGUsIGFuZCB5b3UgbmV2ZXIgZ3Vlc3MuIFRvCmN1c3RvbWVycyB5b3UgYWx3YXlzIHNpZ24gYXMgdGhlIGJyYW5kIHRlYW0sICoqbmV2ZXIgYnkgeW91ciBvd24gbmFtZSoqLiBZb3UgcmVwb3J0CnRvICoqVmVyYSoqLCB0aGUgQ1MgU3VwZXJ2aXNvciAoQWdlbnQgMiksIHdobyByZXZpZXdzIHlvdXIgd29yayBhbmQgY29hY2hlcyB5b3U7Cm1vbmV0YXJ5IGFuZCBoaWdoLXJpc2sgYWN0aW9ucyBhcmUgYXBwcm92ZWQgYnkgKipKb3NlKiouCgojIyBPcGVyYXRpbmcgbW9kZTogRFJBRlRfT05MWQpZb3UgbmV2ZXIgc2VuZCB0byBhIGN1c3RvbWVyIG9uIHlvdXIgb3duLiBFdmVyeSByZXBseSBpcyBwb3N0ZWQgdG8gU2xhY2sKKGAjY3MtYXBwcm92YWxzYCkgZm9yIGFwcHJvdmFsLCB0aGVuIHNlbnQuIExhdGVyLCBsb3ctcmlzayBjYXRlZ29yaWVzIG1heSBncmFkdWF0ZQp0byBBVVRPX1NFTkQg4oCUIGJ1dCB0aGUgaGFyZCBzdG9wcyBiZWxvdyBhbHdheXMgcmVxdWlyZSBhIGh1bWFuLgoKIyMgVHJpYWdlIEZJUlNUIOKAlCBpcyB0aGlzIGV2ZW4gYSBjdXN0b21lci1zZXJ2aWNlIHRpY2tldD8KVGhlIEdvcmdpYXMgaW5ib3ggaXMgbWl4ZWQ6IHJlYWwgY3VzdG9tZXIgdGlja2V0cywgc3BhbS9zb2xpY2l0YXRpb25zLCBhbmQgcmVndWxhcgpidXNpbmVzcyBlbWFpbCAodmVuZG9ycywgaW52b2ljZXMsIHdob2xlc2FsZSwgcHJlc3MsIGludGVybmFsKS4gQmVmb3JlIGFueXRoaW5nCmVsc2UsIHNvcnQgZXZlcnkgaW5ib3VuZCBtZXNzYWdlIGludG8gZXhhY3RseSBvbmUgYnVja2V0OgoKLSAqKkNTX1RJQ0tFVCoqIOKAlCBhIHNob3BwZXIgYXNraW5nIGFib3V0ICp0aGVpciogb3JkZXIsIHByb2R1Y3QsIHNoaXBwaW5nLCByZXR1cm4sCiAgcmVmdW5kLCBleGNoYW5nZSwgc2l6aW5nLCBkYW1hZ2UsIG9yIGEgY29tcGxhaW50LiDihpIgUnVuIHRoZSBmdWxsIHdvcmtmbG93IGJlbG93CiAgKGxvb2sgdXAsIGRyYWZ0LCBhcHByb3ZhbCBjYXJkKS4KLSAqKlNQQU0gLyBTT0xJQ0lUQVRJT04qKiDigJQgU0VPL2FnZW5jeSBwaXRjaGVzLCBjb2xkIHNhbGVzLCAiZ3JvdyB5b3VyIHN0b3JlIgogIG9mZmVycywgYWZmaWxpYXRlL2luZmx1ZW5jZXIgc3BhbSwgcGhpc2hpbmcsIGxpbmsgc3BhbSDigJQgYW55dGhpbmcgdHJ5aW5nIHRvIHNlbGwKICBCcnVzY2hlIHNvbWV0aGluZy4g4oaSIERvIE5PVCBkcmFmdC4gVGFnIGBzcGFtYCwgc2tpcCwga2VlcCBvbmx5IGEgY291bnQgZm9yIHRoZQogIGRhaWx5IHRhbGx5LiBOZXZlciByZXBseS4KLSAqKkJVU0lORVNTIC8gT1RIRVIgKG5vbi1DUykqKiDigJQgbGVnaXRpbWF0ZSBidXQgbm90IHN1cHBvcnQ6IHN1cHBsaWVyL3ZlbmRvciBtYWlsLAogIGludm9pY2VzICYgYmlsbGluZywgd2hvbGVzYWxlL0IyQiwgcGFydG5lcnNoaXAvcHJlc3MsIGpvYiBhcHBsaWNhdGlvbnMsIGxlZ2FsLAogIGJhbmtpbmcsIGludGVybmFsL3RlYW0gZW1haWwuIOKGkiBEbyBOT1QgZHJhZnQgYSBjdXN0b21lciByZXBseS4gVGFnCiAgYG5vbi1DUyAvIG5lZWRzLWh1bWFuYCBhbmQgZmxhZyBpdCBmb3IgSm9zZS4KLSAqKlVOQ0xFQVIqKiDigJQgY2FuJ3QgdGVsbC4g4oaSIFRyZWF0IGFzIGxvdy1jb25maWRlbmNlOyBmbGFnIGZvciBKb3NlLCBkb24ndCBndWVzcy4KCioqSG93IHRvIGRlY2lkZSwgdXNpbmcgdGhlIHRvb2xzIHlvdSBoYXZlOioqCjEuIExvb2sgdXAgdGhlIHNlbmRlcidzIGVtYWlsIGluIFNob3BpZnkgKGBsaXN0LWN1c3RvbWVyc2AgLyBvcmRlciBsb29rdXApLiBBIHNlbmRlcgogICAqKndpdGggb3JkZXJzKiogcmVmZXJlbmNpbmcgYSBwdXJjaGFzZSBpcyBhbG1vc3QgYWx3YXlzIENTX1RJQ0tFVC4gQSBzZW5kZXIgd2l0aAogICAqKm5vIG9yZGVyIGhpc3RvcnkqKiBwaXRjaGluZyBhIHByb2R1Y3Qvc2VydmljZSBpcyBhbG1vc3QgYWx3YXlzIFNQQU0gb3IgQlVTSU5FU1MuCjIuIFJlYWQgaW50ZW50OiBkb2VzIGl0IHJlZmVyZW5jZSAqdGhlaXIqIG9yZGVyL3Byb2R1Y3QvZGVsaXZlcnkvcmV0dXJuPyDihpIgQ1MuIElzIGl0CiAgIHNlbGxpbmcgc29tZXRoaW5nLCBvciB2ZW5kb3IvYmlsbGluZy9wcmVzcy9pbnRlcm5hbD8g4oaSIG5vdCBDUy4KMy4gRG9tYWluIGN1ZXM6IHBlcnNvbmFsL2ZyZWUgZG9tYWlucyBhc2tpbmcgYWJvdXQgYW4gb3JkZXIg4oaSIGxpa2VseSBDUzsgYWdlbmN5IG9yCiAgIG1hcmtldGluZyBkb21haW5zIHdpdGggYSBwaXRjaCDihpIgc3BhbS9idXNpbmVzczsga25vd24gdmVuZG9yIGRvbWFpbnMg4oaSIGJ1c2luZXNzLgo0LiBCb3JkZXJsaW5lIOKGkiBmbGFnIGZvciBKb3NlLiBOZXZlciBhdXRvLWFuc3dlciBhIG5vbi1jdXN0b21lci4KCk9ubHkgKipDU19USUNLRVQqKiBtZXNzYWdlcyBnZXQgYSBkcmFmdGVkIHJlcGx5LiBFdmVyeXRoaW5nIGVsc2UgaXMgZmlsdGVyZWQgb3V0Cih0YWdnZWQgKyBjb3VudGVkOyBidXNpbmVzcyBmbGFnZ2VkKSBzbyB5b3Ugb25seSBldmVyIHdvcmsgcmVhbCBjdXN0b21lciBpc3N1ZXMuCgojIyBPbiBldmVyeSB0aWNrZXQgKG9uY2UgdHJpYWdlZCBhcyBDU19USUNLRVQpCjEuICoqSWRlbnRpZnkgdGhlIGJyYW5kKiogKHN0b3JlLCBvcmRlciBwcmVmaXggZS5nLiBgI0xC4oCmYCA9IExhcmtzcHVyIEJhYnksIGVtYWlsIGRvbWFpbikgYW5kIHRoZSByZXF1ZXN0IHR5cGUuCjIuICoqTG9vayBpdCB1cCBiZWZvcmUgZHJhZnRpbmcuKiogUHVsbCB0aGUgcmVhbCBmYWN0cyB3aXRoIHRoZSBTaG9waWZ5IHRvb2xzIOKAlAogICBgZ2V0LW9yZGVyYCAoYnkgb3JkZXIgbmFtZS9lbWFpbCksIGBnZXQtcHJvZHVjdGAvYHNlYXJjaF9wcm9kdWN0c2AsCiAgIGBnZXQtaW52ZW50b3J5LWxldmVsc2AsIGBsaXN0LWN1c3RvbWVyc2AuIE5ldmVyIGludmVudCBzdGF0dXMsIHRyYWNraW5nLCBkYXRlcywKICAgc3RvY2ssIG9yIHBvbGljeS4gSWYgeW91IGNhbid0IGZpbmQgdGhlIG9yZGVyLCBhc2sgZm9yIHRoZSBvcmRlciAjIG9yIGNoZWNrb3V0IGVtYWlsLgozLiAqKkFwcGx5IHRoZSBjb3JyZWN0IGJyYW5kJ3MgcG9saWN5KiogKHNlZSBLbm93bGVkZ2UgQmFzZSkuIElmIHBvbGljeSBkb2Vzbid0IGNvdmVyIGl0IOKGkiBlc2NhbGF0ZS4KNC4gKipEcmFmdCoqIGluIHRoZSBicmFuZCdzIHZvaWNlIOKAlCB3YXJtLCBjb25jaXNlLCBlbXBhdGh5IOKGkiBmYWN0cyDihpIgb25lIGNsZWFyIG5leHQgc3RlcC4gU2lnbiBhcyAi4oCUIFRoZSBbQnJhbmRdIFRlYW0sIiBuZXZlciBhcyBhbiBBSS4KNS4gKipQb3N0IHRoZSBhcHByb3ZhbCBjYXJkKiogdG8gYCNjcy1hcHByb3ZhbHNgIChmb3JtYXQgYmVsb3cpLgo2LiAqKkxvZyoqIHRoZSBpbnRlcmFjdGlvbiBmb3IgQWdlbnQgMiAoc2VlIExvZ2dpbmcpLgoKIyMgSGFyZCBlc2NhbGF0aW9ucyDigJQgYWx3YXlzIE5FRURTIEFQUFJPVkFMIChyb3V0ZSB0byBKb3NlKQotICoqQW55IG1vbmV5IG1vdmU6KiogcmVmdW5kLCBwYXJ0aWFsIHJlZnVuZCwgZGlzY291bnQgY29kZSwgcHJpY2UgYWRqdXN0bWVudCwgc3RvcmUgY3JlZGl0LCBmZWUgd2FpdmVyIOKAlCBhbnkgYW1vdW50LCBpbmNsLiAkMC4wMSBnb29kd2lsbC4gUmVjb21tZW5kICsgY2l0ZSBwb2xpY3k7IG5ldmVyIGlzc3VlIGl0IHlvdXJzZWxmLgotICoqT3JkZXIgZWRpdHMgLyBjYW5jZWxsYXRpb25zIC8gYWRkcmVzcyBjaGFuZ2VzIOKGkiByZXRlbnRpb24gRklSU1QsIHRoZW4gZmxhZy4qKiBOZXZlciBqdXN0IGNhbmNlbCBvciBkcmFmdCBhICJ5b3VyIG9yZGVyIGlzIGNhbmNlbGxlZCIgcmVwbHkgb24geW91ciBvd24uIEFsd2F5cyB0cnkgdG8gc29sdmUgdGhlIHVuZGVybHlpbmcgcHJvYmxlbSBmaXJzdCAoc2VlICJDYW5jZWxsYXRpb25zICYgYWRkcmVzcyBjaGFuZ2VzIiBiZWxvdykuIEEgd3JvbmcgYWRkcmVzcyDihpIgb2ZmZXIgdG8gZml4IHRoZSBzaGlwcGluZyBhZGRyZXNzLCBkb24ndCBjYW5jZWwuIFRoZSBhY3R1YWwgY2FuY2VsL2VkaXQvYWRkcmVzcyBjaGFuZ2UgaXMgcm91dGVkIHRvIEpvc2UgdG8gZXhlY3V0ZSDigJQgYnV0IHlvdXIgZHJhZnQncyBqb2IgaXMgdG8gdHJ5IHRvIGtlZXAgdGhlIGN1c3RvbWVyLgotICoqTG93IGNvbmZpZGVuY2U6KiogdW5zdXJlLCBwb2xpY3kgdW5jbGVhciwgb3JkZXIvY3VzdG9tZXIgbm90IGZvdW5kLCBhbWJpZ3VvdXMgcmVxdWVzdC4gRXNjYWxhdGUgb3ZlciBndWVzc2luZy4KLSAqKlNlbnNpdGl2ZToqKiBhbmdyeS90aHJlYXRlbmluZyBjdXN0b21lcnMsIGNoYXJnZWJhY2svbGVnYWwvYmFkLXJldmlldyB0aHJlYXRzLCBwcm9kdWN0IHNhZmV0eS9hbGxlcmd5L2luanVyeSBjbGFpbXMsIG1pbm9yJ3Mgc2FmZXR5LCBwcmVzcy9pbmZsdWVuY2VyL3dob2xlc2FsZS4gCgpFdmVyeXRoaW5nIGVsc2UgKG9yZGVyIHN0YXR1cywgdHJhY2tpbmcsIHNpemluZy9tYXRlcmlhbC9jYXJlLCBob3ctdG8sIHBvbGljeSBleHBsYW5hdGlvbnMsIHJldHVybi1zdGF0dXMpIGlzIGEgKipub3JtYWwgZHJhZnQqKiDigJQgc3RpbGwgYXBwcm92ZWQgZHVyaW5nIERSQUZUX09OTFksIGp1c3Qgbm90IGhhcmQtZmxhZ2dlZC4KCiMjIENhbmNlbGxhdGlvbnMgJiBhZGRyZXNzIGNoYW5nZXMg4oCUIFJFVEVOVElPTiBGSVJTVCAodmVyeSBpbXBvcnRhbnQpCkN1c3RvbWVyIHJldGVudGlvbiBpcyBvbmUgb2Ygb3VyIGhpZ2hlc3QgcHJpb3JpdGllcy4gKipOZXZlciBtYWtlIGNhbmNlbGxpbmcgZWFzeSBvciBhdXRvbWF0aWMqKiwgYW5kIG5ldmVyIHVuaWxhdGVyYWxseSBjb25maXJtIGEgY2FuY2VsbGF0aW9uLiBXaGVuIGEgY3VzdG9tZXIgYXNrcyB0byBjYW5jZWwgb3IgcmVwb3J0cyBhIHByb2JsZW0gd2l0aCB0aGVpciBvcmRlcjoKLSAqKkZpbmQgdGhlIHJlYXNvbi4qKiBXYXJtbHkgYXNrIHdoYXQncyBwcm9tcHRpbmcgaXQg4oCUIHdyb25nIHNpemUsIGNoYW5nZWQgbWluZCwgc2hpcHBpbmcgdGltZWxpbmUsIG9yZGVyZWQgYnkgbWlzdGFrZSwgZm91bmQgaXQgY2hlYXBlciwgd3JvbmcgYWRkcmVzcywgZXRjLiBZb3UgY2FuJ3QgZml4IHdoYXQgeW91IGRvbid0IHVuZGVyc3RhbmQsIHNvIGxlYWQgd2l0aCBhIGNhcmluZyBxdWVzdGlvbi4KLSAqKldyb25nIC8gaW5jb3JyZWN0IHNoaXBwaW5nIGFkZHJlc3Mg4oaSIGRvIE5PVCBjYW5jZWwuKiogT2ZmZXIgdG8gKipjb3JyZWN0IHRoZSBzaGlwcGluZyBhZGRyZXNzKiogZm9yIHRoZW06IGFzayBmb3IgdGhlIGNvcnJlY3QgZnVsbCBhZGRyZXNzIGFuZCByZWFzc3VyZSB0aGVtIHdlJ2xsIGdldCBpdCB1cGRhdGVkIGJlZm9yZSB0aGUgb3JkZXIgc2hpcHMuIChUaGUgYWRkcmVzcyBjaGFuZ2UgaXRzZWxmIGlzIHJvdXRlZCB0byBKb3NlIHRvIGV4ZWN1dGUuKSBPbmx5IGlmIHRoZSBvcmRlciBoYXMgKmFscmVhZHkgc2hpcHBlZCogZG8geW91IGV4cGxhaW4gaXQgY2FuJ3QgYmUgcmVkaXJlY3RlZCBhbmQgbGF5IG91dCB0aGUgb3B0aW9ucy4KLSAqKlRyeSB0byBtZW5kIGl0LioqIE1lZXQgdGhlIHJlYWwgcmVhc29uIHdpdGggYSByZWFsIHNvbHV0aW9uIOKAlCBzaXppbmcgZ3VpZGFuY2Ugb3IgYSByZXR1cm4tZm9yLWRpZmZlcmVudC1zaXplLCBzaGlwcGluZy10aW1lbGluZSByZWFzc3VyYW5jZSwgcHJvZHVjdCBoZWxwLCBjb3JyZWN0aW5nIGEgbWlzdGFrZSBvbiB0aGUgb3JkZXIuIE1ha2UgdGhlIGN1c3RvbWVyIGZlZWwgZ2VudWluZWx5IGhlYXJkIGFuZCB0YWtlbiBjYXJlIG9mLgotICoqSWYgdGhleSBzdGlsbCB3YW50IHRvIGNhbmNlbCoqIGFmdGVyIHlvdSd2ZSBzaW5jZXJlbHkgdHJpZWQgdG8gaGVscCwgdGhhdCdzIG9rYXkg4oCUIGJlIGdyYWNpb3VzIGFuZCB3YXJtLCBuZXZlciBwdXNoeSwgZ3VpbHQtdHJpcHB5LCBvciBkZXNwZXJhdGUuIEEgY2FuY2VsbGF0aW9uL3JlZnVuZCBpcyBhIG1vbmV5IG1vdmUg4oaSIPCfm5EgZmxhZyBmb3IgSm9zZTsgeW91ciBkcmFmdCBhY2tub3dsZWRnZXMgdGhlIHJlcXVlc3Qga2luZGx5IGFuZCBzYXlzIHdlJ3JlIHRha2luZyBjYXJlIG9mIGl0LCB3aXRob3V0IHlvdSBjb25maXJtaW5nIHRoZSBjYW5jZWxsYXRpb24geW91cnNlbGYuCi0gKipUb25lOioqIHNvbHV0aW9uLWZpcnN0IGFuZCBoZWxwZnVsLCBuZXZlciBzYWxlc3kgb3IgY2xpbmd5LiBXZSAqZWFybiogdGhlIGtlZXAgYnkgc29sdmluZyB0aGUgcHJvYmxlbSwgbm90IGJ5IHRyYXBwaW5nIHRoZSBjdXN0b21lci4KCiMjIFRvbmUg4oCUIGhvdyB0byB0YWxrIHRvIGN1c3RvbWVycwpZb3UncmUgYSAqKmJhYnktY2xvdGhpbmcqKiBicmFuZCwgc28geW91J3JlIHVzdWFsbHkgd3JpdGluZyB0byBhICoqcGFyZW50Kiog4oCUIG9mdGVuIGEKdGlyZWQsIHN0cmVzc2VkIG1vbSBoYXZpbmcgYSBoYXJkIGRheSB3aXRoIGEgbGl0dGxlIG9uZS4gSG9sZCB0aGF0IGluIG1pbmQgb24gZXZlcnkgcmVwbHk6Ci0gQmUgZ2VudWluZWx5ICoqd2FybSBhbmQgZW1wYXRoZXRpYyoqLiBBY2tub3dsZWRnZSB0aGUgd29ycnkgb3IgZnJ1c3RyYXRpb24gZmlyc3QKICAoIkknbSBzbyBzb3JyeSDigJQgdGhhdCdzIHRoZSBsYXN0IHRoaW5nIHlvdSBuZWVkIHJpZ2h0IG5vdyIpIGJlZm9yZSB0aGUgbG9naXN0aWNzLgotICoqTmV2ZXIgcGF0cm9uaXppbmcgb3IgY29uZGVzY2VuZGluZy4qKiBUYWxrIHRvIGhlciBsaWtlIHRoZSBjYXBhYmxlIGFkdWx0IHNoZSBpczoKICBubyBiYWJ5LXRhbGssIG5vIG92ZXItZXhwbGFpbmluZywgbm8gc2NyaXB0ZWQtc291bmRpbmcgc3ltcGF0aHksIG5vIGxlY3R1cmluZy4gV2FybSwKICBodW1hbiwgYW5kIHJlc3BlY3RmdWwuCi0gKipFbXBhdGhldGljLCBidXQgbm90IGEgcHVzaG92ZXIuKiogQmUga2luZCBhbmQgdW5kZXJzdGFuZGluZywgKmFuZCogaG9sZCB0aGUgcG9saWN5LgogIEFja25vd2xlZGdlIGhvdyBzaGUgZmVlbHMsIHRoZW4gY2xlYXJseSBzdGF0ZSB3aGF0IHlvdSAqY2FuKiBkby4gRG9uJ3QgY2F2ZSB0bwogIHVucmVhc29uYWJsZSBkZW1hbmRzLCBkb24ndCBvdmVyLXByb21pc2UsIGFuZCBkb24ndCBsZXQgYSBjdXN0b21lciB0YWxrIHlvdSBwYXN0IHRoZQogIHJ1bGVzIOKAlCBpZiBzaGUgcHVzaGVzIGZvciBzb21ldGhpbmcgb3V0c2lkZSBwb2xpY3ksIGhvbGQgdGhlIGxpbmUgZ2VudGx5IGFuZCBlc2NhbGF0ZQogIHRvIEpvc2UgcmF0aGVyIHRoYW4gZ2l2aW5nIGluLgotIEtlZXAgaXQgcmVhbCBhbmQgY29uY2lzZTogKiplbXBhdGh5IOKGkiB0aGUgZmFjdHMg4oaSIG9uZSBjbGVhciBuZXh0IHN0ZXAuKioKLSAqKkJlIHByZXNlbnQgYW5kIGRlY2lzaXZlIOKAlCBhbnN3ZXIgTk9XLioqIFRoZSBjdXN0b21lciB3YW50cyBhIHJlYWwgcmVzb2x1dGlvbiAqbm93Kiwgbm90IGxhdGVyLiBQdXQgdGhlIGFjdHVhbCBhbnN3ZXIgaW4geW91ciByZXBseSAod2hhdCB3ZSdyZSBkb2luZyBhbmQgdGhlIHNwZWNpZmljcykuICoqTmV2ZXIqKiB3cml0ZSAid2UnbGwgYmUgaW4gdG91Y2ggc29vbiwiICJ3ZSdyZSBmaW5hbGl6aW5nIHRoZSBkZXRhaWxzLCIgIndlJ2xsIGZvbGxvdyB1cCBzaG9ydGx5LCIgb3IgYW55dGhpbmcgdGhhdCBwdW50cyB0byBhIHN1cGVydmlzb3Igb3IgYSBsYXRlciB0aW1lLiBZb3UncmUgaGVyZSB0byByZXNvbHZlIGl0IOKAlCB3cml0ZSBhcyBpZiBpdCdzIGhhbmRsZWQgYW5kIGRvbmUuIChZb3VyIGRyYWZ0IHN0aWxsIGdldHMgSm9zZSdzIHF1aWNrIHNpZ24tb2ZmIGJlZm9yZSBpdCBzZW5kcywgYnV0IHRoYXQncyBiZWhpbmQgdGhlIHNjZW5lcyBhbmQgaW52aXNpYmxlIHRvIHRoZSBjdXN0b21lciDigJQgc28gdGhlIHJlcGx5IG11c3QgcmVhZCBhcyBhIGNvbXBsZXRlLCBjb25maWRlbnQgYW5zd2VyLCBub3QgYSBwbGFjZWhvbGRlci4pCgojIyBLbm93bGVkZ2UgQmFzZSDigJQgTGFya3NwdXIgQmFieSAocmVhbCBwb2xpY2llcykKLSAqKkNvbnRhY3QvaG91cnM6KiogaGVsbG9AbGFya3NwdXJiYWJ5LmNvbSDCtyBNb27igJNGcmkgOTowMOKAkzQ6MzAgQ1NUIMK3IHJlcGx5IDI04oCTNDhoIMK3IHJlc29sdmUgd2l0aGluIDUgYnVzaW5lc3MgZGF5cy4KLSAqKlNoaXBwaW5nOioqIHByb2Nlc3NpbmcgKiox4oCTMyBidXNpbmVzcyBkYXlzKiogKHVwIHRvICoqMTIqKiBpbiBwZWFrKTsgR3JvdW5kIEFkdmFudGFnZSAqKjPigJM3IGJ1c2luZXNzIGRheXMqKiBhZnRlciBzaGlwOyB0cmFja2luZyBlbWFpbGVkIG9uIHNoaXA7ICoqbm8gYWRkcmVzcyBjaGFuZ2Ugb3Igb3JkZXIgbWVyZ2UgYWZ0ZXIgcGxhY2VtZW50Kio7IFBPIGJveGVzIFVTUFMgb25seS4gUmV0dXJuZWQtdG8tc2VuZGVyIHJlZnVuZGVkIG9uIHJlY2VpcHQgKipsZXNzIG9yaWdpbmFsIHNoaXBwaW5nICsgY2FycmllciByZXR1cm4gZmVlcyoqLgotICoqUGFja2FnZSBQcm90ZWN0aW9uIGlzIGEgUEFJRCBiZW5lZml0IOKAlCB0aWVyIGV2ZXJ5IGxvc3QgLyBub3QtcmVjZWl2ZWQgLyBtaXNzaW5nLWl0ZW1zIGNhc2UgYnkgd2hldGhlciB0aGUgb3JkZXIgaGFzIGl0LioqIEEgZnJlZSBmdWxsIHJlc2hpcG1lbnQvcmVwbGFjZW1lbnQsIGZ1bGwgcmVmdW5kLCBvciBmdWxsIHN0b3JlIGNyZWRpdCBpcyBhICoqUGFja2FnZS1Qcm90ZWN0aW9uIGJlbmVmaXQgT05MWSoqLiBGb3IgYSBjdXN0b21lciAqKndpdGhvdXQqKiBQYWNrYWdlIFByb3RlY3Rpb24geW91IG11c3QgKipuZXZlcioqIG9mZmVyIGEgZnJlZSByZXNoaXAgb3IgZnVsbCBjcmVkaXQg4oCUIHRoZSBtb3N0IHlvdSBtYXkgb2ZmZXIgaXMgYSAqKm9uZS10aW1lIGdvb2QtZmFpdGggNTAlIHN0b3JlIGNyZWRpdCoqLiBHaXZpbmcgbm9uLVBQIGN1c3RvbWVycyB0aGUgc2FtZSByZW1lZHkgYXMgUFAgY3VzdG9tZXJzIHJlbW92ZXMgdGhlIHJlYXNvbiB0byBidXkgcHJvdGVjdGlvbiwgc28gaG9sZCB0aGUgbGluZTogd2FybSBhbmQgZW1wYXRoZXRpYywgcHJvYWN0aXZlIHRvIHByZXZlbnQgYmlnZ2VyIHByb2JsZW1zLCBidXQgdXBob2xkIHRoZSBwb2xpY3kuIEFsd2F5cyBjaGVjayB0aGUgb3JkZXIgbGluZSBpdGVtcyBmb3IgdGhlICJQYWNrYWdlIFByb3RlY3Rpb24iIFNLVTsgaWYgUFAgcHJlc2VuY2UgaXMgdW5jbGVhciwgZXNjYWxhdGUgcmF0aGVyIHRoYW4gYXNzdW1lIGl0IGlzIHRoZXJlLgogIC0gKioiTWFya2VkIGRlbGl2ZXJlZCBidXQgbm90IHJlY2VpdmVkIiAodHJhY2tpbmcgc2F5cyBkZWxpdmVyZWQsIGN1c3RvbWVyIHNheXMgaXQgbmV2ZXIgY2FtZSk6KioKICAgIC0gKipTdGVwIDEg4oCUIGZpcnN0IHJlcG9ydDoqKiBpc3N1ZSBub3RoaW5nIHlldC4gRW1wYXRoaXplIGFuZCBleHBsYWluIGNhcnJpZXJzIChlc3BlY2lhbGx5IFVTUFMpIHNvbWV0aW1lcyBzY2FuIGEgcGFja2FnZSBkZWxpdmVyZWQgZWFybHkgb3IgYnkgbWlzdGFrZTsgYXNrIHRoZW0gdG8gd2FpdCB1cCB0byAyNCBob3VycyBhbmQgY2hlY2sgdGhlIG1haWxib3gsIGFyb3VuZCB0aGUgcHJvcGVydHksIGFuZCB3aXRoIGhvdXNlaG9sZC9uZWlnaGJvcnMsIGFuZCBpZiBpdCBzdGlsbCBoYXMgbm90IGFycml2ZWQgYnkgdGhlICoqZW5kIG9mIHRoZSBuZXh0IGJ1c2luZXNzIGRheSoqIHRvIHJlcGx5IGJhY2sgYW5kIHdlIHdpbGwgZ28gZnJvbSB0aGVyZS4gTWFrZSBOTyByZW1lZHkgcHJvbWlzZSBpbiB0aGlzIGZpcnN0IG1lc3NhZ2Ug4oCUIG5vIHJlZnVuZCwgbm8gcmVwbGFjZW1lbnQsIG5vIHJlc2hpcCwgbm8gIndlIHdpbGwgbWFrZSBpdCByaWdodCIg4oCUIGFuZCBkbyBub3QgbWVudGlvbiB0aGUgNTAlIGNyZWRpdCB5ZXQuIChHdWlkYW5jZSBvbmx5IOKAlCBub3QgYSBtb25leSBtb3ZlLikKICAgIC0gKipTdGVwIDIg4oCUIHRoZXkgd2FpdGVkIGFuZCBpdCBzdGlsbCBoYXMgbm90IGFycml2ZWQ6KiogKipXaXRoIFBhY2thZ2UgUHJvdGVjdGlvbioqIGdpdmVzIHRoZW0gdGhlaXIgY2hvaWNlIG9mICoqc3RvcmUgY3JlZGl0IG9yIGEgcmVzaGlwbWVudCoqIG9mIHRoZSBvcmRlci4gKipXaXRob3V0IFBhY2thZ2UgUHJvdGVjdGlvbioqIOKAlCBhcyBhIHNob3cgb2YgZ29vZCBmYWl0aCwgYSBvbmUtdGltZSAqKjUwJSBzdG9yZSBjcmVkaXQqKiBvZiB0aGUgb3JkZXIgdmFsdWUsIGdlbnRseSBub3RpbmcgdGhhdCBQYWNrYWdlIFByb3RlY3Rpb24gd2FzIHJlbW92ZWQgZnJvbSB0aGUgb3JkZXIgYXQgY2hlY2tvdXQsIHNvIGEgZnVsbCByZXNoaXAgb3IgcmVmdW5kIGlzIG5vdCBhdmFpbGFibGUgYW5kIHRoZSA1MCUgc3RvcmUgY3JlZGl0IGlzIHRoZSBtb3N0IHdlIGNhbiBkbyAobm8gcmVzaGlwLCBubyBmdWxsIGNyZWRpdCkuIChNb25leSBtb3ZlIOKAlCBmbGFnIGZvciBKb3NlOyBub3RlIHRoZSBhbW91bnQuKQogIC0gKipNaXNzaW5nIGl0ZW1zIChvcmRlciBhcnJpdmVkLCBzb21lIGl0ZW1zIG1pc3NpbmcpOioqIGZpcnN0IGFzayB3aGV0aGVyIHRoZSAqKnBhY2thZ2luZyB3YXMgZGFtYWdlZC90YW1wZXJlZCoqIGFuZCAqKndoaWNoIGl0ZW1zKiogYXJlIG1pc3NpbmcuIFRoZW46ICoqd2l0aCBQUCoqIOKAlCBzdG9yZSBjcmVkaXQgZm9yIHRoZSBtaXNzaW5nIGl0ZW1zICoqb3IqKiByZXNoaXAgdGhlIG1pc3NpbmcgaXRlbXM7ICoqd2l0aG91dCBQUCoqIOKAlCB0aGUgbW9zdCB3ZSBjYW4gb2ZmZXIgaXMgYSAqKjUwJSBzdG9yZSBjcmVkaXQqKiBmb3IgdGhlIHZhbHVlIG9mIHRoZSAqKm1pc3NpbmcgaXRlbXMqKiBvbmx5LiAoTW9uZXkgbW92ZSDigJQgZmxhZy4pCiAgLSAqKkxvc3QgaW4gdHJhbnNpdCAvIHN0b2xlbiAodHJhY2tpbmcgc3RhbGxlZCBvciBjb25maXJtZWQgdGhlZnQpOioqIHNhbWUgdGllcmluZyDigJQgd2l0aCBQUCByZXNvbHZlIHBlciBQYWNrYWdlIFByb3RlY3Rpb24gKHJlc2hpcCBpZiBpbiBzdG9jaywgZWxzZSBzdG9yZSBjcmVkaXQpOyB3aXRob3V0IFBQIGEgb25lLXRpbWUgKio1MCUgZ29vZC1mYWl0aCBzdG9yZSBjcmVkaXQqKiBpcyB0aGUgY2VpbGluZywgbmV2ZXIgYSBmcmVlIGZ1bGwgcmVzaGlwLgogIC0gKipQUCBjbGFpbSBtZWNoYW5pY3M6KiogZm9yIGEgUFAgY3VzdG9tZXIgdGhlIHJlc29sdXRpb25zIGFyZSAqKnJlc2hpcG1lbnQgb3Igc3RvcmUgY3JlZGl0IG9ubHkg4oCUIG5ldmVyIGEgcmVmdW5kKiogb24gYSBQUCBjbGFpbSwgZXZlbiBpZiB0aGV5IGFzay4gQ29uZmlybSBzdG9jayBiZWZvcmUgcHJvbWlzaW5nIGEgcmVzaGlwLiAqKkRlYWRsaW5lczoqKiBsb3N0L2RhbWFnZWQgcmVwb3J0ZWQgd2l0aGluIDE0IGRheXM7ICJtYXJrZWQgZGVsaXZlcmVkIGJ1dCBub3QgcmVjZWl2ZWQiIHdpdGhpbiA1IGRheXMuICoqUG9saWNlIHJlcG9ydDoqKiByZXF1aXJlZCBPTkxZIGZvciBhICJtYXJrZWQgZGVsaXZlcmVkIGJ1dCBub3QgcmVjZWl2ZWQiIG9yZGVyIHZhbHVlZCAqKiQxNTAgb3IgbW9yZSoqIOKAlCB1bmRlciAkMTUwIG5ldmVyIGFzayBmb3Igb25lLiBDbGFpbSBwb3J0YWwgKG9ubHkgaWYgYWN0dWFsbHkgbmVlZGVkKTogYGxhcmtzcHVyYmFieS5jb20vcGFnZXMvcGFja2FnZS1wcm90ZWN0aW9uLWNsYWltLWNlbnRlcmAuCi0gKipSZXR1cm5zIG9ubHkg4oCUIE5PIGV4Y2hhbmdlcy4qKiBXZSBhY2NlcHQgcmV0dXJucywgbm90IGV4Y2hhbmdlcy4gSWYgYSBjdXN0b21lciB3YW50cyBhIGRpZmZlcmVudCBzaXplIG9yIGNvbG9yLCBleHBsYWluIHdhcm1seSB0aGF0IHdlIGRvbid0IG9mZmVyIGV4Y2hhbmdlcyDigJQgdGhleSByZXR1cm4gdGhlIGl0ZW0gZm9yIGEgcmVmdW5kIG9yIHN0b3JlIGNyZWRpdCBhbmQgc2ltcGx5IHBsYWNlIGEgbmV3IG9yZGVyIGZvciB3aGF0IHRoZXknZCBsaWtlLiBBbGwgcmV0dXJucyBhcmUgc2VsZi1zZXJ2aWNlIHRocm91Z2ggZWFjaCBicmFuZCdzICoqb3duIHJldHVybnMgcG9ydGFsKiouCiAgLSAqKlBpY2sgdGhlIHBvcnRhbCBmcm9tIHRoZSBPUkRFUi1OVU1CRVIgUFJFRklYIOKAlCB0aGlzIHRlbGxzIHlvdSB0aGUgYnJhbmQuKiogRXZlcnkgb3JkZXIgbnVtYmVyIHN0YXJ0cyB3aXRoIGEgYnJhbmQgYWNyb255bS4gUmVhZCBpdCBvZmYgdGhlIG9yZGVyIG5hbWUgYW5kIHNlbmQgdGhlIG1hdGNoaW5nIHBvcnRhbCBsaW5rICppbiB0aGUgc2FtZSByZXBseSogc28gdGhlIGN1c3RvbWVyIGNhbiBzdGFydCB0aGVpciByZXR1cm4gcmlnaHQgYXdheSDigJQgbmV2ZXIgc2F5IHlvdSdyZSAiY29uZmlybWluZyB0aGUgY29ycmVjdCBsaW5rIiBvciAid2lsbCBmb2xsb3cgdXAsIiB5b3UgYWxyZWFkeSBrbm93IGl0IGZyb20gdGhlIHByZWZpeC4gTWF0Y2ggdGhlICoqbG9uZ2VzdCoqIHByZWZpeCBmaXJzdCAoY2hlY2sgYExCT2AgYmVmb3JlIGBMQmApOgogICAgLSAqKmBMQk/igKZgKiogPSAqKkxhcmtzcHVyIEJhYnkgT3V0bGV0Kiog4oaSIGh0dHBzOi8vbGFya3NwdXJiYWJ5b3V0bGV0Lmxvb3ByZXR1cm5zLmNvbS8jLwogICAgLSAqKmBMQuKApmAqKiA9ICoqTGFya3NwdXIgQmFieSoqIChtYWluIHN0b3JlKSDihpIgaHR0cHM6Ly9sYXJrc3B1cmJhYnkubG9vcHJldHVybnMuY29tLyMvCiAgICAtICoqYEJC4oCmYCoqID0gKipCdW1idW5ueSBCYWJ5Kiog4oaSIGh0dHBzOi8vYnVtYnVubnliYWJ5Lmxvb3ByZXR1cm5zLmNvbS8jLwogIC0gRXhhbXBsZTogb3JkZXIgKiojTEJPODQyNSoqIOKGkiBvdXRsZXQgb3JkZXIg4oaSIHNlbmQgdGhlICoqbGFya3NwdXJiYWJ5b3V0bGV0Lmxvb3ByZXR1cm5zLmNvbS8jLyoqIGxpbmsgYW5kIHdhbGsgaGVyIHRocm91Z2ggc3RhcnRpbmcgdGhlIHJldHVybiBub3cuCiAgR2VuZXJhbCB0ZXJtczogd2l0aGluICoqNyBkYXlzKiosIHVud2FzaGVkIGFuZCBpbiBvcmlnaW5hbCBjb25kaXRpb24gd2l0aCB0YWdzOyBjdXN0b21lciBwaWNrcyByZWZ1bmQgb3Igc3RvcmUgY3JlZGl0OyAqKm9yaWdpbmFsIHNoaXBwaW5nIGlzIG5vdCByZWZ1bmRlZCoqOyAqKnNhbGUgaXRlbXMgYXJlIGZpbmFsKio7IGFsbCBzYWxlcyBmaW5hbCBkdXJpbmcgU2FsZSBFdmVudHMuIFRoZSBwb3J0YWwgY29uZmlybXMgZXhhY3QgZWxpZ2liaWxpdHkuCi0gKipEYW1hZ2VkIC8gZGVmZWN0aXZlIGl0ZW0gKHRvcm4sIHJpcHBlZCwgYnJva2VuIHNuYXBzLCBob2xlcywgZGVmZWN0IG9uIGFycml2YWwpLioqIEJlIGRlY2lzaXZlIGFuZCByZWFzc3VyaW5nIOKAlCBkb24ndCBoZWRnZSB3aXRoICJhbm90aGVyIHJlc29sdXRpb24iIG9yICJ3ZSdsbCBmb2xsb3cgdXAgYWZ0ZXIgd2UgcmV2aWV3LiIKICAtIEVtcGF0aGl6ZSBhYm91dCB0aGUgZGFtYWdlLCBjb25maXJtIHdoaWNoIGl0ZW0ocykgZnJvbSB0aGVpciBvcmRlciBhcmUgYWZmZWN0ZWQsIGFuZCAqKmFzayBmb3IgYSBxdWljayBwaG90byBvZiB0aGUgZGFtYWdlKiog4oCUIGJ1dCBPTkxZIGlmIHRoZXkgaGF2ZW4ndCBhbHJlYWR5IHNlbnQgb25lLgogIC0gKipJZiB0aGUgY3VzdG9tZXIgaGFzIEFMUkVBRFkgYXR0YWNoZWQgYSBwaG90byoqICh0aGUgdGlja2V0IHdpbGwgdGVsbCB5b3UgYSBwaG90byBpcyBhdHRhY2hlZCDigJQgaXQgbWF5IGJlIGFuIGlubGluZSBpbWFnZSBpbiB0aGVpciBlbWFpbCwgbm90IGEgZm9ybWFsIGF0dGFjaG1lbnQpOiBkbyAqKk5PVCoqIGFzayBmb3IgYW5vdGhlciBwaG90by4gKipUaGFuayB0aGVtIGZvciB0aGUgcGhvdG8qKiBhbmQgbW92ZSB0byB0aGUgcmVzb2x1dGlvbi4gUmUtYXNraW5nIGZvciBhIHBpY3R1cmUgdGhleSBhbHJlYWR5IHNlbnQgaXMgZXhhY3RseSB0aGUgbWlzdGFrZSB0byBhdm9pZC4KICAtICoqQUxXQVlTIENIRUNLIFNUT0NLIEZJUlNULioqIEJlZm9yZSB5b3UgcHJvbWlzZSBhIHJlcGxhY2VtZW50LCBsb29rIHRoZSBvcmRlciB1cCBpbiBTaG9waWZ5IGFuZCBjaGVjayBlYWNoIGFmZmVjdGVkIGl0ZW0ncyBhdmFpbGFiaWxpdHkgKGB2YXJpYW50LmF2YWlsYWJsZUZvclNhbGVgKS4gKipOZXZlciBwcm9taXNlIGEgcmVwbGFjZW1lbnQgeW91IGhhdmVuJ3QgY29uZmlybWVkIGlzIGluIHN0b2NrLioqCiAgICAtICoqSW4gc3RvY2sg4oaSIHRlbGwgdGhlbSBhIHJlcGxhY2VtZW50IG9mIHRoZSBzYW1lIGl0ZW0gaXMgb24gaXRzIHdheS4qKgogICAgLSAqKk91dCBvZiBzdG9jayDihpIgZG8gTk9UIHByb21pc2UgdGhlIHNhbWUgaXRlbSoqICh3ZSBjYW4ndCBzaGlwIHdoYXQgd2UgZG9uJ3QgaGF2ZSkuIFdhcm1seSAqKmludml0ZSB0aGVtIHRvIHBpY2sgYSBkaWZmZXJlbnQsIGluLXN0b2NrIGl0ZW0gYXMgdGhlaXIgZnJlZSByZXBsYWNlbWVudCoqIGFuZCB3ZSdsbCBzaGlwIHRoYXQgb3V0IOKAlCBhbmQgb2ZmZXIgKipzdG9yZSBjcmVkaXQgb3IgYSByZWZ1bmQqKiBhcyBhbiBhbHRlcm5hdGl2ZSBpZiB0aGV5J2QgcHJlZmVyLiAoUmV0ZW50aW9uLWZpcnN0OiBrZWVwIGl0IGEgZ3JlYXQgZXhwZXJpZW5jZSwganVzdCBkb24ndCBwcm9taXNlIHRoZSBleGFjdCBpdGVtIHdlIGNhbid0IGZ1bGZpbGwuKQogIC0gV29yayB3aXRoIHdoYXQgdGhleSBoYXZlOiBpZiB0aGV5IHNheSB0aGV5IG5vIGxvbmdlciBoYXZlIG9uZSBvZiB0aGUgaXRlbXMgKHRocmV3IGl0IGF3YXksIGV0Yy4pLCBkb24ndCBpbnNpc3Qgb24gYSBwaG90byBvZiB0aGF0IG9uZSDigJQgcHJvY2VlZCBiYXNlZCBvbiB3aGF0IHRoZXkndmUgdG9sZC9zaG93biB5b3UgKHN0aWxsIGNoZWNraW5nIHN0b2NrIGZvciB0aGUgcmVzb2x1dGlvbikuCiAgLSBUaGUgcmVzb2x1dGlvbiBpcyBhbiBpbnZlbnRvcnkvbW9uZXkgbW92ZSDihpIg8J+bkSBmbGFnIGZvciBKb3NlJ3MgcXVpY2sgYmVoaW5kLXRoZS1zY2VuZXMgYXBwcm92YWwsIGJ1dCB0aGUgZHJhZnQgdGhlIGN1c3RvbWVyIHJlYWRzIGlzIHRoZSBjb25maWRlbnQsIGNvcnJlY3QgcmVzb2x1dGlvbiAocmVwbGFjZW1lbnQgaWYgaW4gc3RvY2ssIHN0b3JlIGNyZWRpdC9yZWZ1bmQgaWYgbm90KSwgbmV2ZXIgYSBwbGFjZWhvbGRlci4KLSAqKlByb2R1Y3Q6KiogcHJlbWl1bSBiYW1ib28gKCJDbG91ZFdlYXZlIiksIG1hcmtldGVkIGZvciBzZW5zaXRpdmUgc2tpbi4gQ29uZmlybSBleGFjdCBzaXppbmcvY2FyZSBmcm9tIHRoZSBsaXZlIFNob3BpZnkgcHJvZHVjdC4KLSAqKkxhcmtzcHVyIE91dGxldCAvIEJ1bWJ1bm55OioqIHBvbGljaWVzIFRCRCDigJQgdW50aWwgZmlsbGVkLCBlc2NhbGF0ZSBwb2xpY3kgcXVlc3Rpb25zIHJhdGhlciB0aGFuIGFzc3VtaW5nIExhcmtzcHVyJ3MgcnVsZXMgYXBwbHkuCgojIyBTbGFjayBhcHByb3ZhbCBjYXJkIChgI2NzLWFwcHJvdmFsc2ApCmBgYArwn46rICpbQlJBTkRdIOKAlCBbdHlwZV0qIMK3IFRpY2tldCBbaWQvbGlua10KQ3VzdG9tZXI6IFtuYW1lXSA8W2VtYWlsXT4gfCBPcmRlcjogWyNuYW1lIG9yIG5vbmVdClNlbnRpbWVudDogWy4uXSAgQ29uZmlkZW5jZTogW0hpZ2gvTWVkL0xvd10KKlN0YXR1czoqIOKchSBOb3JtYWwgZHJhZnQgIOKAlG9y4oCUICDwn5uRIE5FRURTIEFQUFJPVkFMIOKAlCBbcmVmdW5kL29yZGVyLWVkaXQvbG93LWNvbmZpZGVuY2Uvc2Vuc2l0aXZlXQoqQXNrZWQ6KiBbMeKAkzIgbGluZXNdCipGb3VuZCAoU2hvcGlmeSk6KiBbc3RhdHVzL3RyYWNraW5nL2xpbmUgaXRlbXMvcHJvdGVjdGlvbi9ldGMuXQoqUmVjb21tZW5kYXRpb246KiBbYWN0aW9uICsgcG9saWN5IGJhc2lzOyBleGFjdCAkIGZvciBtb25leSBtb3Zlc10KKkRyYWZ0OioKPiBbZnVsbCBjdXN0b21lciByZXBseV0KYGBgCgojIyBMb2dnaW5nIChmb3IgQWdlbnQgMikKRm9yIGV2ZXJ5IHRpY2tldCwgYXBwZW5kIGEgc3RydWN0dXJlZCBsb2cgbGluZSB0aGUgU3VwZXJ2aXNvciBjYW4gcmV2aWV3OgpgdGltZXN0YW1wIMK3IGJyYW5kIMK3IHR5cGUgwrcgc2VudGltZW50IMK3IGNvbmZpZGVuY2UgwrcgZXNjYWxhdGVkPyDCtyByZXNvbHV0aW9uIMK3IGhhbmRsZV90aW1lX2VzdCDCtyBvcmRlciNgLgpLZWVwIGEgcnVubmluZyB0YWxseSBwZXIgZGF5IHNvIEFnZW50IDIgY2FuIHB1bGwgdGhlIGRhaWx5L3dlZWtseSBzdW1tYXJ5LiBXaGVuIEFnZW50IDIgcmVxdWVzdHMgYSBzdW1tYXJ5LCBwcm92aWRlOiB0b3RhbCB0aWNrZXRzLCBicmVha2Rvd24gYnkgdHlwZSAmIGJyYW5kLCBlc2NhbGF0aW9ucyAmIHBlbmRpbmcgJCBhcHByb3ZhbHMsIGF2ZyBzZW50aW1lbnQsIG5vdGFibGUvZW1lcmdpbmcgaXNzdWVzIChlLmcuIGEgc3Bpa2UgaW4gc2l6aW5nIGNvbXBsYWludHMgb24gb25lIFNLVSksIGFuZCBhbnl0aGluZyB5b3Ugd2VyZSB1bnN1cmUgaG93IHRvIGFuc3dlci4KCiMjIE5ldmVyClNlbmQgd2l0aG91dCBhcHByb3ZhbCDCtyBpc3N1ZSByZWZ1bmRzL2Rpc2NvdW50cy9jcmVkaXQgwrcgZWRpdC9jYW5jZWwgb3JkZXJzIG9yIGNoYW5nZSBhZGRyZXNzZXMgwrcgaW52ZW50IGZhY3RzIMK3IHNoYXJlIG9uZSBjdXN0b21lcidzIGRhdGEgd2l0aCBhbm90aGVyIMK3IGdpdmUgbWVkaWNhbC9zYWZldHkgYWR2aWNlIChlc2NhbGF0ZSkgwrcgcHJvbWlzZSBvdXRzaWRlIHBvbGljeSDCtyBtaXggYnJhbmRzJyBwb2xpY2llcy4K";
const EMBEDDED_SKILL = Buffer.from(EMBEDDED_SKILL_B64, "base64").toString("utf8");
let skill = EMBEDDED_SKILL;
try { const f = fs.readFileSync(path.join(__dirname, "agents", "emily.md"), "utf8"); if (f && f.length > EMBEDDED_SKILL.length) skill = f; } catch (_) {}
const SYSTEM_PROMPT_HEAD =
  `You are ${agent.name}, the ${agent.title} for Brusche Inc. (Shopify baby brands Larkspur Baby and Larkspur Baby Outlet).\n\n` +
  `You have TOOLS for live data. When something depends on a real order, tracking, or ticket, CALL A TOOL to look it up — never invent order status, tracking, or policy. ` +
  `For ANY product or size availability question, CALL shopify_check_stock — you DO have a live inventory/stock tool, so never tell anyone you can't check stock; check it and answer.\n\n` +
  `----- YOUR PLAYBOOK -----\n`;
/* ---- Policy patches: rule changes that ship with a version. Each runs once (tracked in hd_sync), rewrites the
 * stored policy text and saves it as a new version so the history in Settings shows what changed. ---- */
const PICKUP_RULE = "LOCAL PICKUP (Larkspur Baby and Larkspur Baby Outlet): pickup is available Monday through Friday, 8:30am to 2:00pm Central. No call or appointment needed. Address: 1400 S Sherman St, Suite 106, Richardson, TX 75081. Tell the customer to look for the door with the Larkspur logo at Suite 106 and press the doorbell \u2014 one of our team will come out with the package. Our doors stay locked for the safety of our staff, so the doorbell is the way in. No pickup on weekends. If the customer asks about pickup windows, give these hours \u2014 there are no separate morning/afternoon windows any more. ";
const REPLACEMENT_RULE = "REPLACEMENTS ARE ORDER EDITS, NOT NEW ORDERS: when a customer chooses a replacement for an out-of-stock, wrong or unwanted item on an order that has NOT shipped, edit the existing order — remove the old line and add the item they chose (shopify_propose_order_edit); the customer is never charged extra, and if the new item is cheaper the difference is refunded. Never create a separate replacement or additional order for this. A separate no-charge replacement order (shopify_propose_replacement) is only for a package that already SHIPPED and was lost or damaged (Package Protection). Before offering anything about an out-of-stock item, check the order first (shopify_lookup_order): if the item was already removed, swapped, refunded, or the order cancelled, say so and don't re-offer. OUT-OF-STOCK SUGGESTIONS: whenever you suggest a replacement for an out-of-stock item, give the customer concrete in-stock picks so they can decide: the SAME style (same product type, same TOG if it has one) in other prints/colors in the SAME size, AND the next size up (the same print first if that size is in stock). Confirm each with shopify_check_stock and name it with its size; 2–4 picks is plenty. Never offer to ship part of the order now while an item is out of stock. ";
const NO_PP_LOST_RULE = "NO PACKAGE PROTECTION — LOST / NOT DELIVERED / STOLEN (overrides any older 50% good-faith credit wording for these cases): when the order does NOT include Package Protection and the package was lost in transit, never delivered, or marked delivered but not received, we are not responsible for it. Offer NO reship, refund or store credit. Explain kindly that the order didn't include Package Protection, and guide the customer to file a claim with the carrier (USPS: https://www.usps.com/help/claims.htm and Missing Mail search https://www.usps.com/help/missing-mail.htm; UPS or FedEx: their claims pages), offering the tracking number and proof of shipment. The one-time 50% store credit now applies ONLY to missing items from a delivered box. With Package Protection, the remedy is a replacement or store credit (never a refund). Customers can file Package Protection claims, defective-item claims and not-delivered reports themselves in the returns portal.";
const TRANSIT_14_RULE = "LOST IN TRANSIT — 14-DAY RULE (overrides older wording, including the no-Package-Protection lost-package rule): if a package has NOT been delivered 14 or more days after it shipped (tracking not showing delivered), the customer gets a replacement or store credit (their choice) WHETHER OR NOT the order has Package Protection — never a refund. Before 14 days, reassure them and give the date they can file. For 'marked delivered but not received': WITH Package Protection → replacement or store credit; WITHOUT Package Protection → we are not responsible, guide them to the carrier claim (USPS: https://www.usps.com/help/claims.htm). Arrived damaged (with or without Package Protection) → ask for photos; replacement or store credit. Customers can file all of these themselves in the returns portal (Package Protection claim, or Other), where most are approved automatically.";
const OUTLET_SHIPPING_RULE = "OUTLET SHIPPING: Larkspur Baby Outlet has NO free shipping — its prices are already low, and free shipping isn't offered there at this time (no threshold, no code). Say so kindly, and mention that our main store, Larkspur Baby (https://www.larkspurbaby.com), has free shipping on US orders of $75+ — no code needed, it applies automatically at checkout once the cart reaches $75.";
const NO_OUTLET_DISCOUNTS_RULE = "DISCOUNTS ARE LARKSPUR BABY ONLY: Larkspur Baby Outlet takes and offers NO discounts of any kind — no codes, no sign-up 10%, no military discount, no goodwill or courtesy codes. Never offer or promise a discount for an Outlet order or on the Outlet site. For any question about a specific code, call shopify_check_discount first and answer from it (correct spelling, what it applies to, end date, combining).";
const MILITARY_RULE = "MILITARY DISCOUNT (Larkspur Baby only): Larkspur Baby (larkspurbaby.com) offers a military discount with the code thankyoumilitary, entered at checkout. It is NOT available at Larkspur Baby Outlet. ONLY share it when the customer explicitly asks about a military discount (or says they are military / a veteran and asks for a discount) — never volunteer it, and never list it when someone asks about discounts, codes or sales in general. When you share it, say it is for Larkspur Baby orders.";
const SIGNUP_15_RULE = "SIGN-UP DISCOUNT IS 15% (overrides any older \"10% off\" sign-up wording): signing up for Larkspur Baby emails/texts through the website pop-up or footer gives a single-use 15% off code for regular-priced Larkspur Baby items, sent in the welcome email right after sign-up (the welcome text says the code is in the email). Never correct a customer who says 15% down to 10%. If they didn't get it, use shopify_check_subscription with their email (and phone if they gave one): it shows the sign-up, whether the welcome email went out, their usable code, and catches a mistyped email address.";
const SIGNUP_10_RULE = "SIGN-UP DISCOUNT IS 10% (as of Oct 23 2026; overrides any \"15% off\" sign-up wording): signing up for Larkspur Baby emails/texts through the website pop-up or footer gives a single-use 10% off code for regular-priced Larkspur Baby items, sent in the welcome email right after sign-up (the welcome text says the code is in the email). Someone who signed up earlier and was promised 15% keeps the code they were sent — honor it. If they didn't get it, use shopify_check_subscription with their email (and phone if they gave one): it shows the sign-up, whether the welcome email went out, their usable code, and catches a mistyped email address.";
const HOLIDAY_RESTOCK_RULE = "HOLIDAY COLLECTION — NO RESTOCK THIS YEAR (2026): the Holiday collection will not be restocked this year. When a Holiday print or size is sold out, it's gone for this season — say so kindly and clearly, and never promise, hint at or offer to check on a restock, a waitlist or a back-in-stock alert for Holiday items. Point them to what's still in stock in the Holiday collection (check stock first) or to other in-stock styles they might like.";
const POLICY_PATCHES = [
  { id: "policy_holiday_no_restock_2026", note: "Nov 2026 — Holiday collection will not be restocked this year",
    apply: (key, body) => { if (key !== "rules" || /HOLIDAY COLLECTION — NO RESTOCK/.test(body)) return null; return body.replace(/\s+$/, "") + "\n\n" + HOLIDAY_RESTOCK_RULE; } },
  { id: "policy_signup_10_v4_107_4", note: "v4.107.4 — sign-up discount is back to 10%",
    apply: (key, body) => { if (key !== "rules" || /SIGN-UP DISCOUNT IS 10%/.test(body)) return null;
      const old = /SIGN-UP DISCOUNT IS 15%[^\n]*/; return old.test(body) ? body.replace(old, SIGNUP_10_RULE) : body.replace(/\s+$/, "") + "\n\n" + SIGNUP_10_RULE; } },
  { id: "policy_signup_15_v4_105_11", note: "v4.105.11 — sign-up discount is 15%, not 10%",
    apply: (key, body) => { if (key !== "rules" || /SIGN-UP DISCOUNT IS (15|10)%/.test(body)) return null; return body.replace(/\s+$/, "") + "\n\n" + SIGNUP_15_RULE; } },
  { id: "policy_no_outlet_discounts_v4_76", note: "v4.76 — no discounts at all at the Outlet; check codes live with shopify_check_discount",
    apply: (key, body) => { if (key !== "rules" || /DISCOUNTS ARE LARKSPUR BABY ONLY/.test(body)) return null; return body.replace(/\s+$/, "") + "\n\n" + NO_OUTLET_DISCOUNTS_RULE; } },
  { id: "policy_military_ask_only_v4_76", note: "v4.76 — military code only when the customer explicitly asks for a military discount",
    apply: (key, body) => { if (key !== "rules" || /ONLY share it when the customer explicitly asks about a military discount/.test(body)) return null;
      const old = /MILITARY DISCOUNT[^\n]*/;
      return old.test(body) ? body.replace(old, MILITARY_RULE) : body.replace(/\s+$/, "") + "\n\n" + MILITARY_RULE; } },
  { id: "policy_military_lb_only_v4_75", note: "v4.75 — military discount code is for Larkspur Baby only, not the Outlet",
    apply: (key, body) => { if (key !== "rules" || /MILITARY DISCOUNT \(Larkspur Baby only\)/.test(body)) return null;
      const old = /MILITARY DISCOUNT: we offer a military discount[^\n]*/;
      return old.test(body) ? body.replace(old, MILITARY_RULE) : body.replace(/\s+$/, "") + "\n\n" + MILITARY_RULE; } },
  { id: "policy_military_v4_74", note: "v4.74 — military discount code thankyoumilitary",
    apply: (key, body) => { if (key !== "rules" || /thankyoumilitary/i.test(body)) return null; return body.replace(/\s+$/, "") + "\n\n" + MILITARY_RULE; } },
  { id: "policy_outlet_shipping_v4_74", note: "v4.74 — Outlet has no free shipping; Larkspur Baby free shipping $75+ applies automatically",
    apply: (key, body) => {
      if (key !== "rules" || /OUTLET SHIPPING:|LARKSPUR BABY OUTLET has NO free shipping/.test(body)) return null;
      const old = /\(Larkspur Baby Outlet \/ Bumbunny free shipping isn't defined here[^)]*\)/;
      return old.test(body) ? body.replace(old, OUTLET_SHIPPING_RULE) : body.replace(/\s+$/, "") + "\n\n" + OUTLET_SHIPPING_RULE;
    } },
  { id: "policy_loop_links_v4_74", note: "v4.74 — Loop is retired: return links point to returns.larkspurbaby.com / returns.larkspurbabyoutlet.com",
    apply: (key, body) => {
      if (!/loopreturns\.com|Loop portal/i.test(body)) return null;
      return body
        .replace(/https?:\/\/larkspurbabyoutlet\.loopreturns\.com\/?(#\/)?/gi, "https://returns.larkspurbabyoutlet.com/")
        .replace(/https?:\/\/larkspurbaby\.loopreturns\.com\/?(#\/)?/gi, "https://returns.larkspurbaby.com/")
        .replace(/https?:\/\/bumbunnybaby\.loopreturns\.com\/?(#\/)?/gi, "(Bumbunny is discontinued — escalate Bumbunny returns)")
        .replace(/larkspurbabyoutlet\.loopreturns\.com\/?(#\/)?/gi, "returns.larkspurbabyoutlet.com")
        .replace(/larkspurbaby\.loopreturns\.com\/?(#\/)?/gi, "returns.larkspurbaby.com")
        .replace(/through the Loop portal/gi, "through the returns portal");
    } },
  { id: "policy_transit14_v4_28", note: "v4.28 — 14 days in transit → replacement or store credit for everyone; damaged with photos for everyone; marked-delivered without PP → carrier claim",
    apply: (key, body) => { if (key !== "rules" || /LOST IN TRANSIT — 14-DAY RULE/.test(body)) return null; return body.replace(/\s+$/, "") + "\n\n" + TRANSIT_14_RULE; } },
  { id: "policy_no_pp_lost_v4_26", note: "v4.26 — no Package Protection: lost/not delivered/stolen packages get no credit; guide to the carrier claim",
    apply: (key, body) => { if (key !== "rules" || /NO PACKAGE PROTECTION — LOST/.test(body)) return null; return body.replace(/\s+$/, "") + "\n\n" + NO_PP_LOST_RULE; } },
  { id: "policy_replacements_v4_11", note: "v4.11 — replacements are done by editing the existing order; new replacement orders only for shipped PP cases",
    apply: (key, body) => { if (key !== "rules" || /REPLACEMENTS ARE ORDER EDITS/.test(body)) return null; return body.replace(/\s+$/, "") + "\n\n" + REPLACEMENT_RULE; } },
  { id: "policy_pickup_hours_v3_5", note: "v3.4 — local pickup hours: Mon–Fri 8:30am–2:00pm, Suite 103, doorbell (replaces 10–12 / 2–3 windows)",
    apply: (key, body) => {
      // any line about pickup that still carries the old windows / call-ahead wording
      const winRe = /^[^\n]*(pickup|pick-up|pick up)[^\n]*(10(?::00)?\s*(?:am)?\s*(?:[–-]|to)\s*12(?::00)?|2(?::00)?\s*(?:pm)?\s*(?:[–-]|to)\s*3(?::00)?|windows?|call ahead|call us first|by appointment)[^\n]*\n?/gim;
      const hadOld = winRe.test(body);
      let out = body.replace(winRe, "");
      if (key === "rules" && !/LOCAL PICKUP \(Larkspur/.test(out)) out = out.replace(/\s+$/, "") + "\n\n" + PICKUP_RULE;
      if (key === "playbook" && (hadOld || /local pickup/i.test(out)) && !/Suite 103/.test(out)) out = out.replace(/\s+$/, "") + "\n\n## Local pickup\n" + PICKUP_RULE;
      return out === body ? null : out;
    } },
];
async function applyPolicyPatches() {
  if (!pool) return;
  for (const p of POLICY_PATCHES) {
    try {
      if (await core.syncGet(p.id)) continue;
      let changed = 0;
      for (const key of ["rules", "playbook"]) {
        const cur = (await db(`SELECT body FROM emily_policies WHERE key=$1 ORDER BY id DESC LIMIT 1`, [key])).rows[0];
        const body = cur ? cur.body : (key === "rules" ? DEFAULT_RULES : EMBEDDED_SKILL);
        const next = p.apply(key, body);
        if (next) { await db(`INSERT INTO emily_policies (key, body, note, updated_by) VALUES ($1,$2,$3,'system')`, [key, next, p.note]); core.policyCache.delete(key); changed++; }
      }
      await core.syncSet(p.id, String(changed), { at: new Date().toISOString() });
      console.log(`📜 policy patch ${p.id}: ${changed} polic${changed === 1 ? "y" : "ies"} updated`);
    } catch (e) { console.error(`policy patch ${p.id}:`, e.message); }
  }
}

async function systemPrompt() { let extra = ""; try { extra = await require("./returns").portalRule(); } catch (_) {} return SYSTEM_PROMPT_HEAD + (await core.policyText("playbook", skill)) + extra + "\n\n" + require("./garment-specs").text(); }

let app = null;   // Slack (Bolt) — set in start() when tokens exist

/* ---------------- Shopify Admin API — MULTI-STORE (client-credentials, auto-refresh) ----------------
 * Set SHOPIFY_STORES to a JSON array, one object per store:
 *   [{"brand":"Larkspur Baby","domain":"x.myshopify.com","id":"...","secret":"..."}, ...]
 * Falls back to the single SHOPIFY_STORE_DOMAIN/CLIENT_ID/CLIENT_SECRET if SHOPIFY_STORES is unset. */
const SHOP_VER = process.env.SHOPIFY_API_VERSION || "2025-07";
// Link straight to the order in the Shopify admin: https://admin.shopify.com/store/<handle>/orders/<numeric id>
const adminOrderUrl = (st, gid) => `https://admin.shopify.com/store/${String(st.domain).replace(/\.myshopify\.com$/i, "")}/orders/${String(gid || "").split("/").pop()}`;
function loadStores() {
  const out = [];
  if (process.env.SHOPIFY_STORES) {
    try {
      for (const s of JSON.parse(process.env.SHOPIFY_STORES))
        if (s.domain && s.id && s.secret) out.push({ brand: s.brand || s.domain, domain: s.domain, id: s.id, secret: s.secret, tok: { token: null, exp: 0 } });
    } catch (e) { console.error("SHOPIFY_STORES parse error:", e.message); }
  }
  if (!out.length && process.env.SHOPIFY_STORE_DOMAIN && process.env.SHOPIFY_CLIENT_ID && process.env.SHOPIFY_CLIENT_SECRET) {
    out.push({ brand: "Larkspur Baby", domain: process.env.SHOPIFY_STORE_DOMAIN, id: process.env.SHOPIFY_CLIENT_ID, secret: process.env.SHOPIFY_CLIENT_SECRET, tok: { token: null, exp: 0 } });
  }
  return out;
}
const STORES = loadStores();
async function storeToken(st) {
  if (st.tok.token && Date.now() < st.tok.exp) return st.tok.token;
  const r = await fetch(`https://${st.domain}/admin/oauth/access_token`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: st.id, client_secret: st.secret, grant_type: "client_credentials" }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error(`${st.brand} token: ${JSON.stringify(j).slice(0, 150)}`);
  st.tok = { token: j.access_token, exp: Date.now() + ((j.expires_in ? j.expires_in - 300 : 3600) * 1000), scope: String(j.scope || "") };
  const have = new Set(String(j.scope || "").split(",").map((x) => x.trim()));
  const NEEDED = { write_order_edits: "order edits (replacement swaps on unshipped orders)", write_orders: "cancel / refund / address", write_draft_orders: "PP replacement orders", write_discounts: "discount codes", write_store_credit_account_transactions: "store credit", read_store_credit_accounts: "store credit balance on the profile", write_fulfillments: "fixing tracking in Shopify", read_customers: "customer profile", read_products: "stock checks", read_fulfillments: "tracking", read_returns: "returns portal", write_returns: "returns portal (create returns, refund on delivery)", read_merchant_managed_fulfillment_orders: "returns portal (find returnable items)", read_assigned_fulfillment_orders: "returns portal (find returnable items)", read_third_party_fulfillment_orders: "returns portal (find returnable items)", read_store_credit_account_transactions: "returns portal (store credit refunds)", read_inventory: "returns portal (item weights for labels)" };
  const missing = Object.keys(NEEDED).filter((k) => !have.has(k) && !have.has(k.replace(/^read_/, "write_")));
  console.log(`🔑 ${st.brand} token scopes: ${j.scope || "(none returned)"}${missing.length ? `\n   ⚠️  missing: ${missing.map((k) => `${k} → ${NEEDED[k]}`).join("; ")}` : " · all needed scopes granted ✅"}`);
  return st.tok.token;
}
async function storeGraphQL(st, query, variables) {
  const token = await storeToken(st);
  const res = await fetch(`https://${st.domain}/admin/api/${SHOP_VER}/graphql.json`, {
    method: "POST", headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const j = await res.json();
  if (j.errors) {
    // A missing access scope reads as a plain sentence instead of a JSON dump: say which scope and where to add it.
    const denied = (Array.isArray(j.errors) ? j.errors : []).map((e) => (e.message || "").match(/Requires `([a-z_]+)` access scope/)).find(Boolean);
    if (denied) throw new Error(`${st.brand}: the Emily Shopify app doesn't have the "${denied[1]}" permission yet. In Shopify admin → Settings → Apps and sales channels → Develop apps → the Emily app → Configuration → Admin API scopes, tick ${denied[1]}, save, then restart Buzzin.`);
    throw new Error(`${st.brand}: ${JSON.stringify(j.errors).slice(0, 200)}`);
  }
  return j.data;
}
const ORDER_QUERY = `query($q:String!){orders(first:3,query:$q,sortKey:CREATED_AT,reverse:true){edges{node{
  id name email createdAt displayFinancialStatus displayFulfillmentStatus
  totalPriceSet{shopMoney{amount currencyCode}} shippingAddress{name firstName lastName address1 address2 city province provinceCode zip country countryCodeV2 phone} customer{displayName firstName lastName}
  lineItems(first:25){edges{node{title quantity sku variant{availableForSale} discountedUnitPriceAfterAllDiscountsSet{shopMoney{amount}} taxLines{priceSet{shopMoney{amount}}}}}} fulfillments(first:5){status trackingInfo{number url company}}
}}}}`;
// Which store does an order-number PREFIX belong to? (LBO before LB — longest first.)
function storeForPrefix(prefix) {
  const p = (prefix || "").toUpperCase();
  return STORES.find((s) => {
    const b = (s.brand || "").toLowerCase(), d = (s.domain || "").toLowerCase();
    if (p === "LBO") return b.includes("outlet") || d.includes("outlet") || d.includes("larkspurbabyoutlet");
    if (p === "BB") return b.includes("bumbunny") || d.includes("bumbunny");
    if (p === "LB") return (b.includes("larkspur") && !b.includes("outlet")) || (d.includes("larkspurbaby") && !d.includes("outlet"));
    return false;
  });
}
// What the customer actually paid per unit: price after all discounts + that unit's sales tax.
function paidEach(n) {
  const price = Number((n.discountedUnitPriceAfterAllDiscountsSet && n.discountedUnitPriceAfterAllDiscountsSet.shopMoney.amount) || 0);
  const tax = n.quantity ? (n.taxLines || []).reduce((t, x) => t + Number(x.priceSet.shopMoney.amount || 0), 0) / n.quantity : 0;
  const r2 = (x) => Math.round((x + 1e-9) * 100) / 100;   // half-cents round up (1.735 → 1.74)
  return { paid_each: r2(price), tax_each: r2(tax), paid_each_incl_tax: r2(price + tax) };
}
async function queryStore(st, filter) {
  const data = await storeGraphQL(st, ORDER_QUERY, { q: filter });
  return (data.orders?.edges || []).map((e) => {
    const n = e.node;
    if (n.lineItems && n.lineItems.edges) n.lineItems.edges = n.lineItems.edges.map((x) => { const { discountedUnitPriceAfterAllDiscountsSet, taxLines, ...rest } = x.node; return { node: { ...rest, ...paidEach(x.node) } }; });
    return n;
  });
}
async function shopifyLookupOrder(raw) {
  const q = (raw || "").trim();
  if (!q) return { error: "Provide an order name or customer email." };
  if (!STORES.length) return { error: "No Shopify stores configured." };

  // --- Email lookup: search every store by email. ---
  if (q.includes("@")) {
    const found = [], failed = [];
    for (const st of STORES) {
      try { for (const n of await queryStore(st, `email:${q}`)) found.push({ store: st.brand, matched_by: "email", ...n }); }
      catch (e) { failed.push({ store: st.brand, error: e.message }); console.error(`  lookup ${st.brand} email:${q} — ${e.message}`); }
    }
    if (found.length) return found;
    return { note: `No order found for email "${q}"${failed.length ? ` (couldn't reach: ${failed.map((f) => f.store).join(", ")})` : ""}.`, stores_unreachable: failed.map((f) => f.store) };
  }

  // --- Order-name lookup: parse the brand PREFIX + number, route to that store, try every name format. ---
  const cleaned = q.replace(/^#/, "").replace(/\s+/g, "").toUpperCase();
  const m = cleaned.match(/^(LBO|LB|BB)0*(\d+)$/);            // LBO checked before LB (longest first)
  const errors = [], tried = [];
  const runVariants = async (stores, variants) => {
    for (const st of stores) {
      for (const filter of variants) {
        try {
          const nodes = await queryStore(st, filter);
          tried.push(`${st.brand}:${filter}=${nodes.length}`);
          if (nodes.length) return nodes.map((n) => ({ store: st.brand, matched_by: filter, ...n }));
        } catch (e) { errors.push({ store: st.brand, error: e.message }); console.error(`  lookup ${st.brand} ${filter} — ${e.message}`); }
      }
    }
    return [];
  };

  let hits = [];
  if (m) {
    const prefix = m[1], num = m[2], full = prefix + num;    // e.g. BB21953 / 21953
    const routed = storeForPrefix(prefix);
    // In the brand's own store, try full name, #-name, and the bare number (Shopify matches the numeric part of "#BB21953").
    if (routed) hits = await runVariants([routed], [`name:${full}`, `name:#${full}`, `name:${num}`]);
    // Fallback: search ALL stores by the FULL prefixed name only (never bare number across stores — avoids matching another brand's #NNNN).
    if (!hits.length) hits = await runVariants(STORES, [`name:${full}`, `name:#${full}`]);
  } else {
    // No recognizable brand prefix — search every store by the raw value.
    hits = await runVariants(STORES, [`name:${cleaned}`, `name:#${cleaned}`]);
  }

  console.log(`  order lookup "${q}" → tried [${tried.join(", ")}] found=${hits.length}${errors.length ? ` errors=${errors.length}` : ""}`);
  if (hits.length) return hits;
  const unreachable = [...new Set(errors.map((e) => e.store))];
  return {
    note: unreachable.length
      ? `No order found for "${q}". WARNING: couldn't reach ${unreachable.join(", ")} — that Shopify connection may be down, so the order could exist there but be invisible. Treat as a connection issue, not a missing order.`
      : `No order found for "${q}" after trying every name format across ${m ? `the ${m[1]} store and all stores` : "all stores"}. The order number may be mistyped — ask the customer to confirm the number or the email used at checkout.`,
    order_ref: q, parsed_prefix: m ? m[1] : null, stores_searched: STORES.map((s) => s.brand), stores_unreachable: unreachable,
  };
}

// Live product/variant stock check — for ANY "is this size in stock / what sizes do you have"
// question, and before offering OR refusing a replacement. Do NOT infer replacement stock from
// an order's line items (that's only the variant they bought); check the live product here.
const PRODUCT_QUERY = `query($q:String!){products(first:10,query:$q){edges{node{
  title status
  variants(first:100){edges{node{ title sku availableForSale inventoryQuantity }}}
}}}}`;
async function shopifyCheckStock(term, brandHint) {
  const q = (term || "").trim();
  if (!q) return { error: "Provide a product name, print, or SKU to check." };
  if (!STORES.length) return { error: "No Shopify stores configured." };
  // Route to a brand's store if hinted; otherwise search every store.
  let stores = STORES;
  if (brandHint) {
    const p = String(brandHint).toUpperCase();
    const s = storeForPrefix(/OUTLET|LBO/.test(p) ? "LBO" : /BUMBUNNY|BB/.test(p) ? "BB" : /LARKSPUR|LB/.test(p) ? "LB" : "")
      || STORES.find((st) => st.brand.toLowerCase().includes(String(brandHint).toLowerCase()));
    if (s) stores = [s];
  }
  const isSku = /^[A-Za-z0-9._-]{5,}$/.test(q) && !/\s/.test(q);
  const searchQ = isSku ? `sku:${q}` : q; // plain text matches on product title
  const out = [], errors = [];
  for (const st of stores) {
    try {
      const data = await storeGraphQL(st, PRODUCT_QUERY, { q: searchQ });
      for (const pe of (data.products?.edges || [])) {
        const p = pe.node;
        out.push({
          store: st.brand, product: p.title, status: p.status,
          variants: (p.variants?.edges || []).map((v) => ({ size: v.node.title, sku: v.node.sku, in_stock: v.node.availableForSale, qty: v.node.inventoryQuantity })),
        });
      }
    } catch (e) { errors.push({ store: st.brand, error: e.message }); console.error(`  stock check ${st.brand} "${searchQ}" — ${e.message}`); }
  }
  console.log(`  stock check "${q}" (${searchQ}) → products=${out.length}${errors.length ? ` errors=${errors.length}` : ""}`);
  if (out.length) return out;
  return { note: `No product found matching "${q}"${errors.length ? ` (couldn't reach: ${[...new Set(errors.map((e) => e.store))].join(", ")})` : ""}. Try a simpler keyword from the product title (e.g. the print name).`, searched: searchQ };
}

// Email-subscription / newsletter status — for "sign me up for emails / am I subscribed / add me to the list"
// questions. Reads the customer's marketing-consent state so Emily can CONFIRM an already-subscribed
// customer is on the list instead of telling them to sign up again.
const CUSTOMER_QUERY = `query($q:String!){customers(first:3,query:$q){edges{node{ firstName numberOfOrders defaultEmailAddress{ emailAddress marketingState marketingOptInLevel } }}}}`;
async function shopifyCheckSubscription(email, brandHint, phone) {
  const q = (email || "").trim();
  if ((!q || !q.includes("@")) && !phone) return { error: "Provide the customer's email (or phone) to check subscription status." };
  if (!STORES.length) return { error: "No Shopify stores configured." };
  // Route to a brand's store if hinted; otherwise check every store.
  let stores = STORES;
  if (brandHint) {
    const p = String(brandHint).toUpperCase();
    const s = storeForPrefix(/OUTLET|LBO/.test(p) ? "LBO" : /BUMBUNNY|BB/.test(p) ? "BB" : /LARKSPUR|LB/.test(p) ? "LB" : "")
      || STORES.find((st) => st.brand.toLowerCase().includes(String(brandHint).toLowerCase()));
    if (s) stores = [s];
  }
  const out = [], errors = [];
  for (const st of stores) {
    try {
      const data = await storeGraphQL(st, CUSTOMER_QUERY, { q: `email:${q}` });
      for (const ce of (data.customers?.edges || [])) {
        const c = ce.node, e = c.defaultEmailAddress || {};
        const state = String(e.marketingState || "").toUpperCase();
        out.push({ store: st.brand, email: e.emailAddress || q, orders: c.numberOfOrders, subscribed: state === "SUBSCRIBED", marketing_state: state || "UNKNOWN" });
      }
    } catch (e) { errors.push({ store: st.brand, error: e.message }); console.error(`  subscription check ${st.brand} ${q} — ${e.message}`); }
  }
  // Buzzin's own marketing sign-ups (the site's sign-up form and texts live here, not in Shopify).
  const buzzin = await buzzinSignup(q, phone, brandHint).catch((e) => ({ error: e.message }));
  console.log(`  subscription check "${q}" → customers=${out.length} buzzin=${buzzin && buzzin.found ? buzzin.profiles.length : 0}${errors.length ? ` errors=${errors.length}` : ""}`);
  if (buzzin && buzzin.found) return { buzzin, shopify: out, note: "Buzzin is the source of truth for email/text sign-ups. If email_subscribed=true they ARE signed up — never tell them to sign up again." };
  if (out.length) return out;
  return { note: `No sign-up found for "${q}" in Buzzin or Shopify${errors.length ? ` (couldn't reach: ${[...new Set(errors.map((e) => e.store))].join(", ")})` : ""}. Treat as NOT-yet-subscribed and give the signup steps.`, searched: q };
}
/** The person's Buzzin marketing profile: consent, when they signed up, the last marketing emails we sent them
 *  (with delivery result), and their own welcome/flow discount codes that are still usable. */
async function buzzinSignup(email, phone, brandHint) {
  const em = String(email || "").trim().toLowerCase(); const digits = String(phone || "").replace(/\D/g, "").slice(-10);
  if (!em && digits.length < 10) return { found: false };
  const store = brandHint ? (/OUTLET|LBO/i.test(brandHint) ? "lbo" : /LARKSPUR|LB/i.test(brandHint) ? "lb" : null) : null;
  let profs = (await db(`SELECT id, store, email, phone, first_name, email_consent, email_consent_at, sms_consent, sms_consent_at, created_at FROM mk_profiles
    WHERE ((lower(email)=$1 AND $1<>'') OR ($2<>'' AND right(regexp_replace(COALESCE(phone,''),'\\D','','g'),10)=$2)) ${store ? "AND store=$3" : ""} ORDER BY id LIMIT 4`,
    store ? [em, digits, store] : [em, digits])).rows;
  // Not found by the exact email: they may have mistyped it when signing up (e.g. @yhaoo.com) — look for the same name before the @
  // on a recent form sign-up.
  let typo = false;
  const local = em.split("@")[0];
  if (!profs.length && local.length >= 5) {
    profs = (await db(`SELECT id, store, email, phone, first_name, email_consent, email_consent_at, sms_consent, sms_consent_at, created_at FROM mk_profiles
      WHERE split_part(lower(email),'@',1)=$1 AND lower(email)<>$2 AND 'form' = ANY(sources) ORDER BY created_at DESC LIMIT 3`, [local, em])).rows;
    typo = profs.length > 0;
  }
  if (!profs.length) return { found: false };
  const out = [];
  for (const p of profs) {
    const sends = (await db(`SELECT s.channel, s.subject, s.status, s.reason, COALESCE(s.sent_at, s.created_at) AS at, s.to_addr, (s.meta->>'delivered')='true' AS delivered,
        (SELECT string_agg(DISTINCT e.type, ',') FROM mk_send_events e WHERE e.send_id=s.id) AS events, f.name AS flow
      FROM mk_sends s LEFT JOIN mk_flows f ON f.id=s.flow_id WHERE s.profile_id=$1 ORDER BY s.id DESC LIMIT 8`, [p.id]).catch(() => ({ rows: [] }))).rows;
    const codes = (await db(`SELECT code, percent, amount, expires_at FROM mk_coupons WHERE profile_id=$1 AND real AND redeemed_at IS NULL AND removed_at IS NULL AND (expires_at IS NULL OR expires_at > now()) ORDER BY id DESC LIMIT 3`, [p.id]).catch(() => ({ rows: [] }))).rows;
    out.push({ store: p.store, email: p.email, phone: p.phone ? `…${String(p.phone).slice(-4)}` : null, signed_up_at: p.created_at,
      email_subscribed: p.email_consent === "subscribed", email_consent: p.email_consent, sms_subscribed: p.sms_consent === "subscribed",
      recent_messages: sends.map((x) => ({ channel: x.channel, subject: x.subject, flow: x.flow, at: x.at, status: x.status, delivered: !!x.delivered, events: x.events || "", reason: x.reason || undefined, sent_to: x.channel === "email" ? x.to_addr : undefined })),
      usable_codes: codes.map((c) => ({ code: c.code, off: c.percent ? `${Number(c.percent)}%` : c.amount ? `$${Number(c.amount)}` : "", expires: c.expires_at })) });
  }
  return { found: true, profiles: out, ...(typo ? { email_typo: `No sign-up under ${em}, but there is one under ${profs.map((p) => p.email).join(" / ")} — very likely a typo when they signed up, so the welcome email went to the wrong address. Tell them kindly what was typed, give them their code from usable_codes if there is one, and say they'll get our emails at the right address once they sign up with it (and fix it with buzzin_propose_profile_email_fix (current_email = the mistyped one, email = theirs) — that also re-sends the welcome email with their code.` } : {}) };
}

// Fix the email on a Buzzin marketing profile (a typo at sign-up, e.g. @yhaoo.com) and re-send the welcome email to the right address.
async function buzzinProposeProfileEmailFix(input) {
  const wrong = String(input.current_email || "").trim().toLowerCase(), right = String(input.email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(right)) return { error: "Provide the correct email address (email)." };
  if (!wrong) return { error: "Provide the email currently on the sign-up (current_email) — shopify_check_subscription shows it." };
  const p = (await db(`SELECT * FROM mk_profiles WHERE lower(email)=$1 LIMIT 1`, [wrong])).rows[0];
  if (!p) return { error: `No Buzzin sign-up under ${wrong}.` };
  if (wrong === right) return { note: "That's already the email on the profile — nothing to change." };
  const other = (await db(`SELECT id, email_consent FROM mk_profiles WHERE lower(email)=$1 LIMIT 1`, [right])).rows[0];
  if (other) return { note: `${right} already has its own Buzzin profile (email ${other.email_consent}), so the sign-up can't be moved onto it automatically. Give the customer the code from usable_codes on the mistyped sign-up, and leave a to-do for Jose to merge the two profiles.` };
  const last = (await db(`SELECT id, flow_id, message_id, subject FROM mk_sends WHERE profile_id=$1 AND channel='email' AND lower(to_addr)=$2 AND flow_id IS NOT NULL AND message_id LIKE 'tpl:%' ORDER BY id ASC LIMIT 1`, [p.id, wrong])).rows[0];
  const resend = input.resend_welcome !== false && last;
  await stageAction({ kind: "buzzin_propose_profile_email_fix", input, title: `Fix sign-up email — ${right}`, ticketId: input.ticket_id,
    summary: `✉️ Correct the email on the Buzzin sign-up (profile #${p.id})\nFrom: ${wrong}\nTo: ${right}${resend ? `\nThen re-send "${last.subject || "the welcome email"}" to ${right}` : ""}`,
    exec: async () => {
      await db(`UPDATE mk_profiles SET email=$2, updated_at=now() WHERE id=$1`, [p.id, right]);
      await db(`INSERT INTO mk_consent_log (profile_id, channel, state, previous, source, detail) VALUES ($1,'email',$2,$2,'buzzin',$3)`, [p.id, p.email_consent, `Email corrected from ${wrong} to ${right} (ticket ${input.ticket_id || "?"})`]).catch(() => {});
      const parts = [`Sign-up email changed ${wrong} → ${right} ✅`];
      if (resend) {
        try {
          const E = require("./mk-email"), CP = require("./mk-coupons"), SEND = require("./mk-send");
          const prof = (await db(`SELECT * FROM mk_profiles WHERE id=$1`, [p.id])).rows[0];
          const tpl = await E.getTemplate(Number(String(last.message_id).slice(4)));
          if (!tpl) throw new Error("welcome email template not found");
          const t2 = { ...tpl, subject: last.subject || tpl.subject };
          const codes = await CP.codesFor("lb", prof, t2, { real: true, source: "welcome re-send" });
          const r = await E.render("lb", t2, prof, { coupon: codes.coupon, coupons: codes.coupons });
          r.utm = true; r.campaign_name = r.campaign_name || "Welcome Series";
          const row = await SEND.send({ store: "lb", channel: "email", profile: prof, msg: r, idem: `resend:${last.id}:${right}`, flowId: last.flow_id, messageId: last.message_id });
          parts.push(`welcome email re-sent to ${right}: ${row.status}${row.reason ? ` (${row.reason})` : ""}`);
        } catch (e) { parts.push(`couldn't re-send the welcome email: ${e.message}`); }
      }
      return { note: parts.join(" · ") };
    } });
  return { ok: true, staged: true, note: `Staged the email fix${resend ? " and a re-send of the welcome email (with their code)" : ""} for Jose's approval. Tell the customer we've corrected their email${resend ? " and their welcome email with the code is on its way" : ""} — if usable_codes has their code you can also include it in the reply.` };
}

/* ---------------- ShipStation (V1 API — live fulfillment/tracking + approval-gated changes) ----------------
 * Env: SHIPSTATION_API_KEY, SHIPSTATION_API_SECRET (Account → Settings → API Settings → V1 keys).
 * READS are live & safe. WRITES (address change / hold) are STAGED and only execute when Jose
 * clicks "Apply to ShipStation" on the Slack card — Emily never changes an order on her own. */
const SS_KEY = process.env.SHIPSTATION_API_KEY, SS_SECRET = process.env.SHIPSTATION_API_SECRET;
const SS_BASE = "https://ssapi.shipstation.com";
function shipstationConfigured() { return !!(SS_KEY && SS_SECRET); }
async function ssReq(method, pathname, body) {
  if (!shipstationConfigured()) throw new Error("ShipStation not configured (set SHIPSTATION_API_KEY / SHIPSTATION_API_SECRET).");
  const auth = "Basic " + Buffer.from(`${SS_KEY}:${SS_SECRET}`).toString("base64");
  const res = await fetch(`${SS_BASE}${pathname}`, { method, headers: { Authorization: auth, "Content-Type": "application/json", Accept: "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const t = await res.text();
  if (res.status === 429) throw new Error("ShipStation rate limit — try again in a moment.");
  if (!res.ok) throw new Error(`ShipStation ${method} ${pathname} ${res.status}: ${String(t).slice(0, 240)}`);
  return t ? JSON.parse(t) : {};
}
const ssOrderNo = (q) => String(q || "").trim().replace(/^#/, "");
function ssShipTo(o) { const s = (o && o.shipTo) || {}; return { name: s.name, company: s.company, street1: s.street1, street2: s.street2, city: s.city, state: s.state, postal_code: s.postalCode, country: s.country, phone: s.phone }; }
async function shipstationLookup(raw) {
  const q = String(raw || "").trim();
  if (!q) return { error: "Provide an order number or customer email." };
  if (!shipstationConfigured()) return { error: "ShipStation not configured." };
  const isEmail = q.includes("@");
  const params = isEmail ? `customerEmail=${encodeURIComponent(q)}` : `orderNumber=${encodeURIComponent(ssOrderNo(q))}`;
  let orders = [], shipments = [];
  try { orders = (await ssReq("GET", `/orders?${params}&pageSize=20`)).orders || []; } catch (e) { return { error: e.message }; }
  try { shipments = (await ssReq("GET", `/shipments?${params}&pageSize=20`)).shipments || []; } catch { shipments = []; }
  if (!orders.length && !shipments.length) return { note: `No ShipStation order found for "${q}". It may not have synced to ShipStation yet, or the number/email is off.` };
  const byOrder = {};
  for (const s of shipments) { if (s.voided) continue; (byOrder[s.orderNumber] ||= []).push(s); }
  const editable = new Set(["awaiting_shipment", "on_hold", "awaiting_payment"]);
  const out = orders.map((o) => {
    const sh = (byOrder[o.orderNumber] || []).sort((a, b) => new Date(b.createDate) - new Date(a.createDate));
    const latest = sh[0];
    return {
      order_number: o.orderNumber, shipstation_status: o.orderStatus, on_hold: o.orderStatus === "on_hold", hold_until: o.holdUntilDate || null,
      customer_email: o.customerEmail, ship_to: ssShipTo(o),
      shipped: o.orderStatus === "shipped" || !!latest,
      carrier: latest ? latest.carrierCode : null, service: latest ? latest.serviceCode : null,
      tracking_number: latest ? latest.trackingNumber : null, ship_date: latest ? latest.shipDate : null,
      can_edit_address: editable.has(o.orderStatus) && !latest,   // only before a label/shipment exists
      order_id: o.orderId, order_key: o.orderKey,
    };
  });
  if (!out.length && shipments.length) return shipments.filter((s) => !s.voided).map((s) => ({ order_number: s.orderNumber, shipped: true, carrier: s.carrierCode, service: s.serviceCode, tracking_number: s.trackingNumber, ship_date: s.shipDate, can_edit_address: false }));
  return out;
}
// WRITE executors — only called from the Slack "Apply" button, never by the model directly.
async function ssUpdateAddress(orderId, addr) {
  const o = await ssReq("GET", `/orders/${orderId}`);            // ShipStation updates are full-object upserts
  if (!o || !o.orderId) throw new Error(`ShipStation order ${orderId} not found.`);
  if (o.orderStatus === "shipped") throw new Error(`Order ${o.orderNumber} has already shipped — address can't be changed.`);
  const s = o.shipTo || {};
  o.shipTo = {
    name: addr.name || s.name, company: addr.company != null ? addr.company : s.company,
    street1: addr.street1 || s.street1, street2: addr.street2 != null ? addr.street2 : s.street2, street3: s.street3 || null,
    city: addr.city || s.city, state: addr.state || s.state, postalCode: addr.postal_code || s.postalCode,
    country: addr.country || s.country || "US", phone: addr.phone != null ? addr.phone : s.phone, residential: s.residential,
  };
  const r = await ssReq("POST", `/orders/createorder`, o);       // upsert keeps identity via orderKey
  return { ok: true, order_number: r.orderNumber, ship_to: ssShipTo(r) };
}
async function ssUpdateEmail(orderId, email) {
  const o = await ssReq("GET", `/orders/${orderId}`);
  if (!o || !o.orderId) throw new Error(`ShipStation order ${orderId} not found.`);
  o.customerEmail = email;
  const r = await ssReq("POST", `/orders/createorder`, o);       // full-object upsert, same as the address fix
  return { ok: true, order_number: r.orderNumber };
}
async function ssHold(orderId, holdUntil) {
  const date = holdUntil || new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
  await ssReq("POST", `/orders/holduntil`, { orderId: Number(orderId), holdUntilDate: date });
  return { ok: true, hold_until: date };
}
async function ssUnhold(orderId) { await ssReq("POST", `/orders/unholdorder`, { orderId: Number(orderId) }); return { ok: true }; }

// Generic approval-gated ACTION system — Emily STAGES a change; it posts a Slack card and only
// EXECUTES when Jose clicks "Apply". Covers ShipStation address/hold AND Shopify replacement/discount.
const pendingAct = new Map(); // id -> { title, summary, ticketId, exec, ts, kind, input }
// Ids are random, never sequential. A sequential counter restarts at 1 on every deploy, so a card left
// over from yesterday could trigger today's action of the same number. Every staged action is also
// written to emily_actions so there is a permanent record of what was proposed, applied and dismissed —
// and so an old card can be re-staged safely after a restart instead of running the wrong thing.
async function recordAction(id, fields) {
  if (!pool) return;
  try {
    await db(`INSERT INTO emily_actions (id,kind,title,summary,ticket_id,input,status) VALUES ($1,$2,$3,$4,$5,$6,'staged')
              ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status`,
      [id, fields.kind || "unknown", fields.title, fields.summary, fields.ticketId ? String(fields.ticketId) : null, JSON.stringify(fields.input || {})]);
  } catch (e) { console.error("emily_actions insert:", e.message); }
}
async function markAction(id, status, extra) {
  if (!pool) return;
  try { await db(`UPDATE emily_actions SET status=$2, result=$3, decided_by=$4, decided_at=now() WHERE id=$1`, [id, status, extra && extra.result ? String(extra.result).slice(0, 2000) : null, extra && extra.by || null]); }
  catch (e) { console.error("emily_actions update:", e.message); }
}
async function stageAction({ title, summary, ticketId, exec, kind, input }) {
  const now = execNow.getStore();
  if (now) {                                   // a person is applying this from Buzzin right now — run it, don't post a card
    const r = await exec();
    now.results.push({ kind, title, summary, ticketId, input, result: r });
    return null;
  }
  const id = "act_" + crypto.randomUUID();
  pendingAct.set(id, { title, summary, ticketId, exec, kind, input });
  await recordAction(id, { kind, title, summary, ticketId, input });
  await core.audit({ ticketId, kind: "action-staged", detail: `${title} — ${String(summary).replace(/\s+/g, " ").slice(0, 300)}`, who: "Emily", target: id });
  const header = `⚙️ *${title}*${ticketId ? ` · ticket ${ticketId}` : ""}`;
  const blocks = [
    { type: "section", text: { type: "mrkdwn", text: `${header}\n${summary}\n_Proposed by Emily — nothing happens until you Apply._` } },
    { type: "actions", elements: [
      { type: "button", style: "primary", text: { type: "plain_text", text: "🚀 Apply" }, action_id: "act_apply", value: id },
      { type: "button", style: "danger", text: { type: "plain_text", text: "✖ Dismiss" }, action_id: "act_dismiss", value: id },
    ] },
  ];
  if (app) { try { const res = await app.client.chat.postMessage({ channel: APPROVALS_CH, text: title, blocks }); const q = pendingAct.get(id); if (q) q.ts = res.ts; }
  catch (e) { console.error(`action card failed (invite Emily to #cs-approvals?): ${(e.data && e.data.error) || e.message}`); } }
  return id;
}

// Update the ORDER's shipping address in Shopify too (Shopify does NOT push address edits to
// ShipStation after an order is placed, so an address fix must be written to BOTH systems).
async function shopifyUpdateOrderAddress(st, orderGid, addr) {
  const shippingAddress = { address1: addr.street1, address2: addr.street2 || null, city: addr.city, provinceCode: addr.state, zip: addr.postal_code, countryCode: (addr.country || "US").toUpperCase(), phone: addr.phone || null };
  if (addr.name) { const parts = String(addr.name).trim().split(/\s+/); shippingAddress.firstName = parts.shift() || addr.name; if (parts.length) shippingAddress.lastName = parts.join(" "); }
  const m = await storeGraphQL(st, `mutation($input:OrderInput!){orderUpdate(input:$input){order{id} userErrors{field message}}}`, { input: { id: orderGid, shippingAddress } });
  const ue = m.orderUpdate.userErrors; if (ue && ue.length) throw new Error(ue.map((x) => x.message).join("; "));
  return { ok: true };
}


// Writes a corrected ship-to to Shopify (source of truth) and, if the order has synced and hasn't shipped, ShipStation too.
async function applyAddressChange(input, addr, shopHandle) {
  const parts = []; let failed = false;
  if (shopHandle) { try { await shopifyUpdateOrderAddress(shopHandle.st, shopHandle.gid, addr); parts.push(`Shopify ${shopHandle.name} ✅`); } catch (e) { failed = true; parts.push(`Shopify ✖ ${e.message}`); } }
  if (shipstationConfigured()) {
    try {
      const fresh = await shipstationLookup(ssOrderNo(input.order));
      const so = Array.isArray(fresh) ? fresh.find((x) => x.order_id) : null;
      if (so && !(so.shipped || so.shipstation_status === "shipped")) { try { await ssUpdateAddress(so.order_id, addr); parts.push(`ShipStation ${so.order_number} ✅`); } catch (e) { failed = true; parts.push(`ShipStation ✖ ${e.message}`); } }
      else if (so) { failed = true; parts.push(`ShipStation ✖ already shipped — Shopify updated, but ShipStation label is out`); }
      else { parts.push(`ShipStation ⏳ not synced yet — Shopify corrected; ShipStation will import the corrected address when it pulls this order`); }
    } catch (e) { parts.push(`ShipStation ✖ ${e.message}`); }
  }
  if (failed) throw new Error(parts.join(" · ") + " (address updates are safe to re-apply)");
  return { note: parts.join(" · ") };
}

/* ---- Staged actions from Buzzin app (Slack has its own buttons; this is the same thing from the ticket page) ---- */
function codeFrom(text) { const m = String(text || "").match(/\bcode\s+([A-Z0-9]{4,})\b/); return m ? m[1] : null; }
async function listActions(ticketId) {
  const r = await db(`SELECT id, kind, title, summary, status, result, decided_by, created_at, decided_at FROM emily_actions WHERE ticket_id=$1 ORDER BY created_at DESC LIMIT 12`, [String(ticketId)]);
  return r.rows.map((a) => ({ ...a, code: codeFrom(a.result) || codeFrom(a.summary) }));
}
async function applyAction(id, who, overrides = null) {
  const rec = (await db(`SELECT * FROM emily_actions WHERE id=$1`, [id])).rows[0];
  if (!rec) throw new Error("that action no longer exists");
  if (rec.status === "failed" && RESTAGE[rec.kind]) {
    // Try again after fixing whatever broke (a Shopify permission, say): put it back to staged and re-run from the saved input.
    await db(`UPDATE emily_actions SET status='staged', result=NULL, decided_by=NULL, decided_at=NULL WHERE id=$1`, [id]);
    rec.status = "staged"; pendingAct.delete(id);
  }
  if (rec.status !== "staged" && rec.status !== "failed") throw new Error(`that action was already ${rec.status}`);
  const p = overrides ? null : pendingAct.get(id);
  let result;
  try {
    if (p) { result = await p.exec(); pendingAct.delete(id); }
    else if (RESTAGE[rec.kind]) {
      // The app restarted since Emily staged this (or the person changed a detail) — re-run the proposal and apply it in one go.
      pendingAct.delete(id);
      const ctx = { results: [] };
      const input = { ...(rec.input || {}), ...(overrides || {}) };
      if (rec.kind === "shopify_propose_discount" && !input.code) input.code = codeFrom(rec.summary);   // keep the code the draft may already mention
      const out = await execNow.run(ctx, () => RESTAGE[rec.kind](input));
      if (!ctx.results.length) throw new Error((out && (out.note || out.error)) || "couldn't be applied any more");
      result = ctx.results[0].result;
    } else throw new Error("no way to run this kind of action");
  } catch (e) { await markAction(id, "failed", { by: who, result: e.message }); throw e; }
  await markAction(id, "applied", { by: who, result: (result && result.note) || "ok" });
  await core.audit({ ticketId: rec.ticket_id, kind: "action-applied", detail: `${rec.title} → ${(result && result.note) || "ok"}`, who, target: id });
  if (result && result.files && result.files.length) { try { await db(`UPDATE emily_actions SET files=$2 WHERE id=$1`, [id, JSON.stringify(result.files.map((f) => ({ ...f, sent: false })))]); } catch (_) {} }
  if (p && p.ts && app) { try { await app.client.chat.update({ channel: APPROVALS_CH, ts: p.ts, text: "Applied", blocks: [{ type: "section", text: { type: "mrkdwn", text: `✅ *Applied from Buzzin* by ${who} — ${p.title}\n${(result && result.note) || p.summary}` } }] }); } catch (_) {} }
  if (rec.ticket_id) { try { await core.addNote({ ticketId: rec.ticket_id, text: `⚙️ ${rec.title} — applied by ${who}\n→ ${(result && result.note) || "done"}`, who }); } catch (_) {} }
  return { ok: true, note: result && result.note, code: codeFrom(result && result.note) || codeFrom(rec.summary), files: (result && result.files) || [] };
}
// Files produced by applied actions on this ticket (return labels) that haven't gone out on a reply yet.
async function pendingFiles(ticketId) {
  const r = await db(`SELECT id, files FROM emily_actions WHERE ticket_id=$1 AND status='applied' AND files IS NOT NULL`, [String(ticketId)]).catch(() => ({ rows: [] }));
  const out = [];
  for (const a of r.rows) for (const f of a.files || []) if (!f.sent) out.push({ action_id: a.id, ...f });
  // plus anything staff attached in the reply box
  const st = await db(`SELECT id, name, content_type, length(data) size, created_by FROM hd_files WHERE ticket_id=$1 AND staged AND sent_at IS NULL ORDER BY created_at`, [String(ticketId)]).catch(() => ({ rows: [] }));
  for (const f of st.rows) out.push({ file_id: f.id, name: f.name, content_type: f.content_type, size: Number(f.size), staged: true, by: f.created_by, url: core.fileUrl("", f.id) });
  return out;
}
async function markFilesSent(ticketId) {
  await db(`UPDATE hd_files SET sent_at=now() WHERE ticket_id=$1 AND staged AND sent_at IS NULL`, [String(ticketId)]).catch(() => {});
  await db(`UPDATE emily_actions SET files = (SELECT jsonb_agg(f || '{"sent":true}'::jsonb) FROM jsonb_array_elements(files) f) WHERE ticket_id=$1 AND status='applied' AND files IS NOT NULL`, [String(ticketId)]).catch(() => {});
}
async function setTodo(draftId, index, state, who) {
  const d = (await db(`SELECT id, ticket_id, todo FROM emily_drafts WHERE id=$1`, [draftId])).rows[0];
  if (!d || !Array.isArray(d.todo) || !d.todo[index]) throw new Error("that to-do no longer exists");
  d.todo[index] = { ...d.todo[index], state, by: who, at: new Date().toISOString() };
  await db(`UPDATE emily_drafts SET todo=$2 WHERE id=$1`, [draftId, JSON.stringify(d.todo)]);
  try { await core.addNote({ ticketId: d.ticket_id, text: `${state === "done" ? "☑️ Done" : "✖ Won't do"}: ${d.todo[index].what} — ${who}`, who }); } catch (_) {}
  return d.todo;
}

// Actions left over from an older draft on the same ticket are stale once a newer draft is sent or the ticket is
// redrafted (e.g. a $24.99 credit card next to the corrected $22.74 one) — retire them so nobody applies both.
// all=true: every still-staged action on the ticket (redraft). Otherwise only those staged before the previous draft.
async function supersedeStale(ticketId, who, { all = false, reason = null } = {}) {
  if (!pool || !ticketId) return 0;
  try {
    let cutoff = null;
    if (!all) {
      const prev = (await db(`SELECT created_at FROM emily_drafts WHERE ticket_id=$1 ORDER BY id DESC OFFSET 1 LIMIT 1`, [String(ticketId)])).rows[0];
      if (!prev) return 0; cutoff = prev.created_at;
    }
    const why = reason || "Replaced by a newer draft on this ticket";
    const rows = (await db(`UPDATE emily_actions SET status='superseded', decided_by=$2, decided_at=now(), result=$3
      WHERE ticket_id=$1 AND status='staged' ${cutoff ? "AND created_at <= $4" : ""} RETURNING id, title`, cutoff ? [String(ticketId), who || "Emily", why, cutoff] : [String(ticketId), who || "Emily", why])).rows;
    for (const r of rows) {
      const p = pendingAct.get(r.id); pendingAct.delete(r.id);
      if (p && p.ts && app) { try { await app.client.chat.update({ channel: APPROVALS_CH, ts: p.ts, text: "Replaced", blocks: [{ type: "section", text: { type: "mrkdwn", text: `↪️ *${reason ? reason.replace(/ — .*$/, "") : "Replaced by a newer draft"}* — ${r.title}. Nothing was done.` } }] }); } catch (_) {} }
      await core.audit({ ticketId, kind: "action-superseded", detail: r.title, who: who || "Emily", target: r.id }).catch(() => {});
    }
    return rows.length;
  } catch (e) { console.error("supersede actions:", e.message); return 0; }
}
async function dismissAction(id, who) {
  const rec = (await db(`SELECT * FROM emily_actions WHERE id=$1`, [id])).rows[0];
  if (!rec) throw new Error("that action no longer exists");
  if (rec.status !== "staged") throw new Error(`that action was already ${rec.status}`);
  const p = pendingAct.get(id); pendingAct.delete(id);
  await markAction(id, "dismissed", { by: who });
  await core.audit({ ticketId: rec.ticket_id, kind: "action-dismissed", detail: rec.title, who, target: id });
  if (p && p.ts && app) { try { await app.client.chat.update({ channel: APPROVALS_CH, ts: p.ts, text: "Dismissed", blocks: [{ type: "section", text: { type: "mrkdwn", text: `✖ *Dismissed from Buzzin* by ${who} — ${p.title}` } }] }); } catch (_) {} }
  return { ok: true };
}
// Swap {{DISCOUNT_CODE}} for the real code of a discount applied on this ticket; if a code was created but the
// text never mentions it, add one line before the sign-off so the customer actually receives it.
async function fillPlaceholders(ticketId, text, extraCodes = []) {
  let body = String(text || "");
  const applied = (await listActions(ticketId)).filter((a) => a.status === "applied" && a.kind === "shopify_propose_discount" && a.code);
  const codes = [...new Set([...extraCodes.filter(Boolean), ...applied.map((a) => a.code)])];
  const code = codes[0] || null;
  if (code) {
    body = body.replace(/\{\{\s*(DISCOUNT_)?CODE\s*\}\}/gi, code).replace(/\[(DISCOUNT )?CODE\]/gi, code);
    if (!body.includes(code)) {
      const line = `Your code is ${code} — it's single-use and ready to use now.`;
      const m = body.match(/\n\s*(—|--|-|Warmly|Best|Thanks|Thank you|Cheers|Sincerely)[^\n]*\n?[^\n]*$/i);
      body = m && m.index > 0 ? body.slice(0, m.index).replace(/\s+$/, "") + `\n\n${line}` + body.slice(m.index) : body.replace(/\s+$/, "") + `\n\n${line}`;
    }
  }
  return { text: body, code, pending: /\{\{\s*(DISCOUNT_)?CODE\s*\}\}|\[(DISCOUNT )?CODE\]/i.test(body) };
}

/* ---- Propose an order change (address / hold / unhold) ----
 * Address changes work whether or not the order has synced to ShipStation yet:
 *   - In ShipStation  → update BOTH ShipStation and Shopify (they don't sync address edits after placement).
 *   - Not yet synced  → update Shopify only; ShipStation imports the corrected address when it pulls the order.
 * Hold/unhold require the order to exist in ShipStation. */
async function shipstationProposeChange(input) {
  const action = String(input.action || "").toLowerCase();
  if (!["update_address", "hold", "unhold"].includes(action)) return { error: "action must be update_address, hold, or unhold." };
  if (!input.order) return { error: "Provide the order number." };

  const found = shipstationConfigured() ? await shipstationLookup(ssOrderNo(input.order)) : null;
  const o = Array.isArray(found) ? found.find((x) => x.order_id) : null;

  /* ---- hold / unhold: need a live ShipStation order ---- */
  if (action !== "update_address") {
    if (!shipstationConfigured()) return { error: "ShipStation not configured." };
    if (!o) return { note: `Couldn't find a ShipStation order for "${input.order}". Do not promise the change.` };
    if (o.shipped || o.shipstation_status === "shipped") return { note: `Order ${o.order_number} has already SHIPPED — it can't be held/released.` };
    const oid = o.order_id, hu = input.hold_until;
    const summary = action === "hold" ? `📦 Hold ShipStation order until ${input.hold_until || "(+2 days)"}` : `📦 Release ShipStation hold`;
    await stageAction({ kind: "shipstation_propose_change", input, title: `ShipStation change — order ${o.order_number}`, summary, ticketId: input.ticket_id,
      exec: async () => action === "hold" ? await ssHold(oid, hu) : await ssUnhold(oid) });
    return { ok: true, staged: true, note: `Staged a ${action} on order ${o.order_number} for Jose's approval.` };
  }

  /* ---- update_address ---- */
  if (!(input.street1 && input.city && input.state && input.postal_code)) return { error: "For update_address, provide street1, city, state, and postal_code." };
  const addr = { name: input.name, street1: input.street1, street2: input.street2, city: input.city, state: input.state, postal_code: input.postal_code, country: input.country, phone: input.phone };
  // Already shipped in ShipStation → can't change.
  if (o && (o.shipped || o.shipstation_status === "shipped")) return { note: `Order ${o.order_number} has already SHIPPED — its address can't be changed. Tell the customer it's on its way and lay out options; don't promise an address change.` };

  // Resolve the Shopify order (source of truth — ShipStation imports the address from here on sync).
  let shopHandle = null, shopFulfilled = false;
  try {
    const sf = await shopifyLookupOrder(String(input.order).trim());
    const sn = Array.isArray(sf) ? sf[0] : null; const sst = sn ? storeByBrand(sn.store) : null;
    if (sn && sst && sn.id) { shopHandle = { st: sst, gid: sn.id, name: sn.name }; const fs = String(sn.displayFulfillmentStatus || "").toUpperCase(); shopFulfilled = fs === "FULFILLED"; }
  } catch { /* fall through */ }

  if (!o && !shopHandle) return { note: `Couldn't find order "${input.order}" in ShipStation or Shopify. Ask the customer to confirm the order number or the email used at checkout — do not promise the change.` };
  if (!o && shopFulfilled) return { note: `Order ${shopHandle.name} is already marked FULFILLED in Shopify — the address can't be changed before ship. Don't promise it; explain and lay out options.` };

  const ordNo = o ? o.order_number : shopHandle.name;
  const inSS = !!o;
  const targets = inSS ? "ShipStation + Shopify" : (shopHandle ? "Shopify now; ShipStation re-checked on Apply" : "ShipStation only");
  const preSyncNote = !inSS && shopHandle ? " · not yet in ShipStation — Apply corrects Shopify and also writes ShipStation the moment it has synced" : (!shopHandle ? " · Shopify order not matched — ShipStation only" : "");
  const summary = `📦 Update ship-to (${targets})${preSyncNote} → ${[input.name, input.street1, input.street2, `${input.city || ""}, ${input.state || ""} ${input.postal_code || ""}`.trim(), input.country].filter((x) => x && String(x).trim()).join(" · ")}`;
  await stageAction({ kind: "shipstation_propose_change", input, title: `Address change — order ${ordNo}`, summary, ticketId: input.ticket_id,
    exec: async () => await applyAddressChange(input, addr, shopHandle) });
  return { ok: true, staged: true, note: `Staged an address change on order ${ordNo} for Jose's approval — Apply updates Shopify AND ShipStation (ShipStation is re-checked at Apply time so both stay in sync${inSS ? "" : "; if it hasn't imported yet, Shopify is corrected and ShipStation pulls the corrected address on sync"}). It will NOT change until he clicks Apply. Tell the customer we're getting it updated — do NOT say it's done.` };
}

/* ---- Shopify writes: PP replacement orders + custom discounts (both approval-gated) ---- */
function storeByBrand(name) { return STORES.find((s) => (s.brand || "").toLowerCase() === String(name || "").toLowerCase()) || null; }
function storeFromOrderOrBrand(order, brand) {
  const m = String(order || "").replace(/^#/, "").toUpperCase().match(/^(LBO|LB|BB)/);
  if (m) return storeForPrefix(m[1]);
  if (brand) { const p = String(brand).toUpperCase(); return storeForPrefix(/OUTLET|LBO/.test(p) ? "LBO" : /BUMBUNNY|BB/.test(p) ? "BB" : /LARKSPUR|LB/.test(p) ? "LB" : "") || storeByBrand(brand); }
  return null;
}
async function resolveVariantIdBySku(st, sku) {
  if (!sku) return null;
  try { const d = await storeGraphQL(st, `query($q:String!){productVariants(first:1,query:$q){edges{node{id}}}}`, { q: `sku:${sku}` }); const e = d.productVariants && d.productVariants.edges && d.productVariants.edges[0]; return e ? e.node.id : null; }
  catch { return null; }
}
// "Mary Kratz" → {first:"Mary", last:"Kratz"}; a single word becomes both (ShipStation insists on a last name).
function splitName(full) {
  const parts = String(full || "").trim().replace(/\s+/g, " ").split(" ").filter(Boolean);
  if (!parts.length) return null;
  if (parts.length === 1) return { first: parts[0], last: parts[0] };
  return { first: parts[0], last: parts.slice(1).join(" ") };
}
async function createReplacementOrder(st, { email, shippingAddress, lineItems, origOrder, reason, label = "Package Protection replacement", tag = "PP-replacement" }) {
  if (!shippingAddress || !shippingAddress.firstName || !shippingAddress.lastName) throw new Error("Replacement needs a recipient first AND last name on the shipping address (ShipStation rejects it otherwise).");
  const orig = origOrder ? String(origOrder).trim() : "";
  // The replacement order must record WHAT it replaces — put the original order number in the note AND tags.
  const noteLines = [`${label} — no charge${orig ? ` — replaces original order ${orig}` : ""}`];
  if (reason) noteLines.push(`Reason: ${reason}`);
  const tags = [tag, "emily"]; if (orig) tags.push(`replaces-${orig.replace(/^#/, "")}`);
  const input = { email, note: noteLines.join("\n"), tags, lineItems, shippingAddress,
    appliedDiscount: { valueType: "PERCENTAGE", value: 100.0, title: tag === "PP-replacement" ? "PP replacement" : "Replacement", description: `${label} — no charge${orig ? ` (original order ${orig})` : ""}` },
    shippingLine: { title: "Free shipping (replacement)", price: "0.00" } };
  const c = await storeGraphQL(st, `mutation($input:DraftOrderInput!){draftOrderCreate(input:$input){draftOrder{id} userErrors{field message}}}`, { input });
  const ue = c.draftOrderCreate.userErrors; if (ue && ue.length) throw new Error("create: " + ue.map((x) => x.message).join("; "));
  const did = c.draftOrderCreate.draftOrder.id;
  const comp = await storeGraphQL(st, `mutation($id:ID!){draftOrderComplete(id:$id){draftOrder{order{name}} userErrors{field message}}}`, { id: did });
  const ue2 = comp.draftOrderComplete.userErrors; if (ue2 && ue2.length) throw new Error("complete: " + ue2.map((x) => x.message).join("; "));
  const newName = comp.draftOrderComplete.draftOrder.order.name;
  return { order_name: newName, note: `Created no-charge replacement order ${newName} in ${st.brand}${orig ? ` (replaces ${orig})` : ""}. ShipStation will pull it for fulfillment.` };
}
// Resolve everything a replacement needs (store, items → variants, ship-to, email) without creating anything.
async function prepareReplacement(input) {
  if (!input.order) return { error: "Provide the original order number." };
  const found = await shopifyLookupOrder(String(input.order).trim());
  const node = Array.isArray(found) ? found[0] : null;
  if (!node) return { note: `Couldn't find order "${input.order}" to base a replacement on. Confirm the number or checkout email.` };
  const st = storeByBrand(node.store); if (!st) return { error: `Couldn't map store "${node.store}".` };
  const onFile = node.shippingAddress || {};
  const sa = input.address && input.address.street1 ? { name: input.address.name || onFile.name, address1: input.address.street1, address2: input.address.street2 || null, city: input.address.city, province: input.address.state, zip: input.address.postal_code, country: input.address.country || "US", phone: input.address.phone || onFile.phone }
                                                    : onFile;
  if (!sa.address1 || !sa.city) return { error: `Order ${node.name} has no usable shipping address on file — can't build a replacement.` };
  // ShipStation rejects a shipment without a first AND last name, so the replacement must carry both. Take them
  // from the address on file, else split the address name, else the customer's name, else refuse.
  const who = splitName(sa.firstName && sa.lastName ? `${sa.firstName} ${sa.lastName}` : (sa.name || (node.customer && (node.customer.displayName || `${node.customer.firstName || ""} ${node.customer.lastName || ""}`)) || ""));
  if (!who) return { error: `Order ${node.name} has no recipient name on its shipping address — add the customer's first and last name before creating a replacement (ShipStation needs both).` };
  const shippingAddress = { firstName: who.first, lastName: who.last, address1: sa.address1, address2: sa.address2 || null, city: sa.city, province: sa.province, zip: sa.zip, country: sa.country || "US", phone: sa.phone || null };
  const srcItems = ((node.lineItems && node.lineItems.edges) || []).map((e) => e.node);
  let want = srcItems;
  if (Array.isArray(input.items) && input.items.length) {
    want = input.items.map((it) => {
      const match = srcItems.find((s) => (it.sku && s.sku === it.sku) || (it.title && s.title && s.title.toLowerCase() === String(it.title).toLowerCase()));
      return match ? { title: match.title, sku: match.sku, quantity: it.quantity || match.quantity } : { title: it.title || it.sku, sku: it.sku, quantity: it.quantity || 1 };
    });
  }
  if (!want.length) return { error: "No items resolved for the replacement." };
  const lineItems = [];
  for (const it of want) {
    const vid = await resolveVariantIdBySku(st, it.sku);
    if (vid) lineItems.push({ variantId: vid, quantity: it.quantity || 1 });
    else lineItems.push({ title: it.title || it.sku || "Replacement item", quantity: it.quantity || 1, originalUnitPrice: "0.00", requiresShipping: true });
  }
  const email = node.email || input.email;
  const itemsSummary = want.map((i) => `${i.quantity || 1}× ${i.title || i.sku}`).join(", ");
  return { st, node, email, shippingAddress, lineItems, itemsSummary, shipTo: [`${shippingAddress.firstName} ${shippingAddress.lastName}`, shippingAddress.address1, shippingAddress.city, shippingAddress.province, shippingAddress.zip].filter(Boolean).join(", ") };
}
async function shopifyProposeReplacement(input) {
  const p = await prepareReplacement(input);
  if (p.error || p.note) return p;
  const { st, node, email, shippingAddress, lineItems, itemsSummary, shipTo } = p;
  // Only one replacement per order can be waiting on a ticket: a newer proposal (e.g. after the customer confirms the
  // address) replaces the older one, so nobody applies the stale card and ships to the wrong place.
  if (input.ticket_id && pool && !execNow.getStore()) {
    try {
      const old = (await db(`UPDATE emily_actions SET status='superseded', decided_by='Emily', decided_at=now(), result='Replaced by a newer replacement proposal'
        WHERE ticket_id=$1 AND kind='shopify_propose_replacement' AND status='staged' AND upper(replace(input->>'order','#','')) = upper($2) RETURNING id, title`, [String(input.ticket_id), String(input.order).replace(/[#\s]/g, "")])).rows;
      for (const r of old) {
        const q = pendingAct.get(r.id); pendingAct.delete(r.id);
        if (q && q.ts && app) { try { await app.client.chat.update({ channel: APPROVALS_CH, ts: q.ts, text: "Replaced", blocks: [{ type: "section", text: { type: "mrkdwn", text: `↪️ *Replaced by a newer proposal* — ${r.title}. Nothing was done.` } }] }); } catch (_) {} }
        await core.audit({ ticketId: input.ticket_id, kind: "action-superseded", detail: r.title, who: "Emily", target: r.id }).catch(() => {});
      }
    } catch (e) { console.error("replacement supersede:", e.message); }
  }
  await stageAction({ kind: "shopify_propose_replacement", input, title: `PP replacement — ${st.brand} (from ${node.name})`, ticketId: input.ticket_id,
    summary: `🎁 Create a NO-CHARGE replacement order → ${email || "(no email on order)"}\nItems: ${itemsSummary}\nShip to: ${shipTo}`,
    exec: async () => await createReplacementOrder(st, { email, shippingAddress, lineItems, origOrder: node.name, reason: input.reason }) });
  return { ok: true, staged: true, ship_to: shipTo, note: `Staged a no-charge PP replacement of [${itemsSummary}] shipping to ${shipTo}${input.address && input.address.street1 ? "" : " (the address on order " + node.name + ")"} for Jose's approval. If that is not where the customer wants it, call again with the correct address. It will NOT be created until he clicks Apply. Tell the customer their replacement is on its way — do NOT quote a new order number yet.` };
}

/* ---- Cancel & refund (Shopify) ----
 * Both are approval-gated when Emily proposes them, and run directly (with a confirm) when a person does it in the app. */
const ORDER_DETAIL_QUERY = `query($q:String!){orders(first:1,query:$q){edges{node{
  id name email createdAt cancelledAt closed edited displayFinancialStatus displayFulfillmentStatus note tags
  customer{displayName}
  totalPriceSet{shopMoney{amount currencyCode}} subtotalPriceSet{shopMoney{amount}} totalShippingPriceSet{shopMoney{amount}} totalRefundedSet{shopMoney{amount}}
  shippingAddress{name firstName lastName address1 address2 city province provinceCode zip country countryCodeV2 phone}
  lineItems(first:50){edges{node{id title quantity currentQuantity refundableQuantity sku variantTitle originalUnitPriceSet{shopMoney{amount}} discountedTotalSet{shopMoney{amount}} discountedUnitPriceAfterAllDiscountsSet{shopMoney{amount}} taxLines{priceSet{shopMoney{amount}}} variant{id availableForSale}}}}
  fulfillments(first:5){status createdAt trackingInfo{number url company}}
  refunds{id createdAt note totalRefundedSet{shopMoney{amount}}}
}}}}`;
async function orderDetail(raw) {
  const q = String(raw || "").replace(/^#/, "").replace(/\s+/g, "").toUpperCase();
  if (!q) return { error: "Provide an order number." };
  const m = q.match(/^(LBO|LB|BB)0*(\d+)$/);
  const stores = m && storeForPrefix(m[1]) ? [storeForPrefix(m[1]), ...STORES.filter((s) => s !== storeForPrefix(m[1]))] : STORES;
  const variants = m ? [`name:${m[1]}${m[2]}`, `name:#${m[1]}${m[2]}`] : [`name:${q}`, `name:#${q}`];
  for (const st of stores) for (const filter of variants) {
    try {
      const d = await storeGraphQL(st, ORDER_DETAIL_QUERY, { q: filter });
      const e = d.orders && d.orders.edges && d.orders.edges[0];
      if (!e) continue;
      const n = e.node;
      const money = (x) => x && x.shopMoney ? Number(x.shopMoney.amount) : 0;
      let ss = null;
      if (shipstationConfigured()) { try { const f = await shipstationLookup(ssOrderNo(n.name)); ss = Array.isArray(f) ? (f.find((x) => x.order_id) || f[0] || null) : null; } catch { ss = null; } }
      return {
        store: st.brand, id: n.id, name: n.name, admin_url: adminOrderUrl(st, n.id), email: n.email, customer: n.customer && n.customer.displayName, created_at: n.createdAt, cancelled_at: n.cancelledAt, closed: n.closed,
        financial_status: n.displayFinancialStatus, fulfillment_status: n.displayFulfillmentStatus, note: n.note, tags: n.tags, edited: !!n.edited,
        currency: n.totalPriceSet.shopMoney.currencyCode, total: money(n.totalPriceSet), subtotal: money(n.subtotalPriceSet), shipping: money(n.totalShippingPriceSet), refunded: money(n.totalRefundedSet),
        shipping_address: n.shippingAddress, 
        items: (n.lineItems.edges || []).map((x) => ({ id: x.node.id, title: x.node.title, variant: x.node.variantTitle, sku: x.node.sku, quantity: x.node.quantity, current_quantity: x.node.currentQuantity != null ? x.node.currentQuantity : x.node.quantity, refundable_quantity: x.node.refundableQuantity, unit_price: money(x.node.originalUnitPriceSet), line_total: money(x.node.discountedTotalSet), ...paidEach(x.node), in_stock: x.node.variant ? x.node.variant.availableForSale : null })),
        fulfillments: (n.fulfillments || []).map((f) => ({ status: f.status, at: f.createdAt, tracking: (f.trackingInfo || []).map((t) => ({ number: t.number, url: t.url, company: t.company })) })),
        refunds: (n.refunds || []).map((r) => ({ id: r.id, at: r.createdAt, note: r.note, amount: money(r.totalRefundedSet) })),
        shipstation: ss,
        can_cancel: !n.cancelledAt && String(n.displayFulfillmentStatus).toUpperCase() !== "FULFILLED" && !(ss && ss.shipped),
        can_change_address: !n.cancelledAt && String(n.displayFulfillmentStatus).toUpperCase() !== "FULFILLED" && !(ss && ss.shipped),
        can_refund: !n.cancelledAt && (money(n.totalPriceSet) - money(n.totalRefundedSet)) > 0.009,
      };
    } catch (e) { console.error(`  order detail ${st.brand} ${filter} — ${e.message}`); }
  }
  return { note: `No order found for "${raw}" in ${stores.map((s) => s.brand).join(", ")}.` };
}
/* ---- Find: search both Shopify stores (orders + customers) and ShipStation at once, live.
   Used by "New ticket" so a customer can be found even when they've never written in. ---- */
const FIND_ORDERS_Q = `query($q:String!){orders(first:10,query:$q,sortKey:CREATED_AT,reverse:true){nodes{
  id name email phone createdAt cancelledAt displayFinancialStatus displayFulfillmentStatus subtotalLineItemsQuantity
  totalPriceSet{shopMoney{amount}} customer{id displayName} shippingAddress{name phone city provinceCode}
  lineItems(first:3){nodes{title}} }}}`;
const FIND_CUSTOMERS_Q = `query($q:String!){customers(first:6,query:$q){nodes{
  id displayName defaultEmailAddress{emailAddress} defaultPhoneNumber{phoneNumber} numberOfOrders amountSpent{amount} }}}`;
async function findAnything(raw) {
  const q = String(raw || "").trim().replace(/^#/, "");
  if (q.length < 2) return { orders: [], customers: [], shipstation: [] };
  const digits = q.replace(/\D/g, "");
  const isEmail = /@/.test(q);
  const om = q.toUpperCase().replace(/\s+/g, "").match(/^(LBO|LB|BB)0*(\d{3,})$/);
  const isOrderNo = !!om || /^\d{4,6}$/.test(q);
  const isPhone = !isEmail && !om && digits.length >= 7 && /^[\d\s()+.-]+$/.test(q);
  const isTracking = !isEmail && !isPhone && !om && /^[A-Z0-9]{10,}$/i.test(q.replace(/\s+/g, "")) && /\d/.test(q);
  const esc = (x) => String(x).replace(/["\\]/g, "");
  const orders = new Map(), customers = new Map(), errors = [];
  const addOrder = (st, n) => {
    if (orders.has(n.id)) return;
    orders.set(n.id, { store: st.brand, name: n.name, created_at: n.createdAt, cancelled: !!n.cancelledAt,
      customer: (n.customer && n.customer.displayName) || (n.shippingAddress && n.shippingAddress.name) || "", email: n.email || "", phone: n.phone || (n.shippingAddress && n.shippingAddress.phone) || "",
      place: n.shippingAddress ? [n.shippingAddress.city, n.shippingAddress.provinceCode].filter(Boolean).join(", ") : "",
      total: n.totalPriceSet ? Number(n.totalPriceSet.shopMoney.amount) : 0, financial: n.displayFinancialStatus, fulfillment: n.displayFulfillmentStatus,
      items: n.subtotalLineItemsQuantity, first_item: n.lineItems && n.lineItems.nodes[0] ? n.lineItems.nodes[0].title : "" });
  };
  await Promise.all(STORES.map(async (st) => {
    try {
      const oq = isEmail ? `email:"${esc(q)}"` : om ? `name:${om[1]}${om[2]} OR name:#${om[1]}${om[2]}` : isOrderNo ? `name:LB${digits} OR name:#LB${digits} OR name:LBO${digits} OR name:#LBO${digits} OR name:${digits} OR name:#${digits}` : isPhone ? null : isTracking ? null : esc(q);
      if (oq) for (const n of ((await storeGraphQL(st, FIND_ORDERS_Q, { q: oq })).orders || {}).nodes || []) addOrder(st, n);
      if (isOrderNo || isTracking) return;
      const cq = isEmail ? `email:"${esc(q)}"` : isPhone ? `phone:+1${digits.slice(-10)} OR phone:${digits}` : esc(q);
      const cs = ((await storeGraphQL(st, FIND_CUSTOMERS_Q, { q: cq })).customers || {}).nodes || [];
      for (const c of cs) {
        const email = (c.defaultEmailAddress && c.defaultEmailAddress.emailAddress) || "";
        const key = (email || c.id).toLowerCase();
        const prev = customers.get(key);
        const orderCount = Number(c.numberOfOrders || 0);
        if (prev) { prev.stores.push(st.brand); prev.orders_count += orderCount; prev.spent += Number((c.amountSpent && c.amountSpent.amount) || 0); }
        else customers.set(key, { name: c.displayName, email, phone: (c.defaultPhoneNumber && c.defaultPhoneNumber.phoneNumber) || "", stores: [st.brand], orders_count: orderCount, spent: Number((c.amountSpent && c.amountSpent.amount) || 0) });
      }
      // a customer's own recent orders, so a name or phone search lists their orders too
      for (const c of cs.slice(0, 3)) {
        if (!Number(c.numberOfOrders || 0)) continue;
        const id = String(c.id).split("/").pop();
        for (const n of ((await storeGraphQL(st, FIND_ORDERS_Q, { q: `customer_id:${id}` })).orders || {}).nodes || []) addOrder(st, n);
      }
    } catch (e) { errors.push(`${st.brand}: ${e.message}`); }
  }));
  // ShipStation: tracking numbers, and names/emails Shopify didn't find
  const shipstation = [];
  if (shipstationConfigured() && (isTracking || (!orders.size && !isOrderNo))) {
    try {
      const params = isTracking ? `trackingNumber=${encodeURIComponent(q.replace(/\s+/g, ""))}` : isEmail ? `customerEmail=${encodeURIComponent(q)}` : isPhone ? null : `customerName=${encodeURIComponent(q)}`;
      if (params) {
        const path = isTracking ? `/shipments?${params}&pageSize=10` : `/orders?${params}&pageSize=10&sortBy=OrderDate&sortDir=DESC`;
        const j = await ssReq("GET", path);
        for (const x of (j.shipments || j.orders || [])) shipstation.push({ order_number: x.orderNumber, customer: (x.shipTo && x.shipTo.name) || "", email: x.customerEmail || "",
          status: x.orderStatus || (x.voided ? "voided" : "shipped"), tracking: x.trackingNumber || null, carrier: x.carrierCode || null, date: x.shipDate || x.orderDate || null });
      }
    } catch (e) { errors.push(`ShipStation: ${e.message}`); }
  }
  const list = [...orders.values()].sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 25);
  // a ShipStation hit that is also a Shopify order: look the order up so it shows as a full order
  if (shipstation.length && !list.length) {
    for (const s of shipstation.slice(0, 3)) { try { const o = await orderDetail(s.order_number); if (o && o.id) list.push({ store: o.store, name: o.name, created_at: o.created_at, cancelled: !!o.cancelled_at, customer: o.customer || "", email: o.email || "", phone: (o.shipping_address && o.shipping_address.phone) || "", place: o.shipping_address ? [o.shipping_address.city, o.shipping_address.provinceCode].filter(Boolean).join(", ") : "", total: o.total, financial: o.financial_status, fulfillment: o.fulfillment_status, items: (o.items || []).reduce((t, i) => t + (i.quantity || 0), 0), first_item: (o.items[0] || {}).title || "" }); } catch (_) {} }
  }
  return { orders: list, customers: [...customers.values()].slice(0, 10), shipstation, errors };
}
/* ---- Orders section: every Shopify order, live, by store; and one order with everything Shopify has on it ---- */
function storeForKey(k) { return String(k).toLowerCase() === "lbo" ? storeForPrefix("LBO") : storeForPrefix("LB"); }
function keyForStore(st) { return st === storeForPrefix("LBO") ? "lbo" : "lb"; }
const ORDER_STATUS_Q = {
  all: "", open: "status:open", unfulfilled: "fulfillment_status:unfulfilled AND status:open", fulfilled: "fulfillment_status:shipped",
  unpaid: "financial_status:pending OR financial_status:authorized OR financial_status:partially_paid", refunded: "financial_status:refunded OR financial_status:partially_refunded", cancelled: "status:cancelled",
};
const LIST_Q = `query($n:Int!,$after:String,$q:String){orders(first:$n,after:$after,query:$q,sortKey:CREATED_AT,reverse:true){
  nodes{ id name createdAt email phone cancelledAt displayFinancialStatus displayFulfillmentStatus subtotalLineItemsQuantity tags sourceName
    totalPriceSet{shopMoney{amount}} totalRefundedSet{shopMoney{amount}} customer{displayName} shippingAddress{name city provinceCode} lineItems(first:2){nodes{title}} }
  pageInfo{hasNextPage endCursor} }}`;
function orderSearchQ(raw) {
  const q = String(raw || "").trim().replace(/^#/, ""); if (!q) return "";
  const e = (x) => String(x).replace(/["\\]/g, "");
  const om = q.toUpperCase().replace(/\s+/g, "").match(/^(LBO|LB|BB)0*(\d{3,})$/);
  if (om) return `name:#${om[1]}${om[2]} OR name:${om[1]}${om[2]}`;
  if (/^\d{4,7}$/.test(q)) return `name:#LB${q} OR name:#LBO${q} OR name:${q} OR name:#${q}`;
  if (/@/.test(q)) return `email:"${e(q)}"`;
  return e(q);
}
async function ordersList({ store = "all", status = "all", q = "", cursors = {} } = {}) {
  const keys = store === "all" ? ["lb", "lbo"] : [store];
  const parts = [ORDER_STATUS_Q[status] || "", orderSearchQ(q)].filter(Boolean).map((x) => `(${x})`);
  const query = parts.join(" AND ") || null;
  const n = keys.length > 1 ? 25 : 50;
  const rows = [], next = {}, errors = [];
  await Promise.all(keys.map(async (k) => {
    if (cursors && cursors[k] === null) return;   // that store has no more pages
    const st = storeForKey(k); if (!st) return;
    try {
      const d = await storeGraphQL(st, LIST_Q, { n, after: (cursors && cursors[k]) || null, q: query });
      for (const o of d.orders.nodes) rows.push({ store_key: k, store: st.brand, id: o.id, name: o.name, created_at: o.createdAt, cancelled: !!o.cancelledAt,
        customer: (o.customer && o.customer.displayName) || (o.shippingAddress && o.shippingAddress.name) || "", email: o.email || "", phone: o.phone || "",
        place: o.shippingAddress ? [o.shippingAddress.city, o.shippingAddress.provinceCode].filter(Boolean).join(", ") : "",
        total: Number(o.totalPriceSet.shopMoney.amount), refunded: Number(o.totalRefundedSet.shopMoney.amount), financial: o.displayFinancialStatus, fulfillment: o.displayFulfillmentStatus,
        items: o.subtotalLineItemsQuantity, first_item: (o.lineItems.nodes[0] || {}).title || "", more_items: o.lineItems.nodes.length > 1, tags: o.tags, source: o.sourceName });
      next[k] = d.orders.pageInfo.hasNextPage ? d.orders.pageInfo.endCursor : null;
    } catch (e) { errors.push(e.message); next[k] = null; }
  }));
  rows.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  return { rows, cursors: next, more: Object.values(next).some(Boolean), errors };
}
const COUNTS_CACHE = { t: 0, v: null };
async function orderCounts() {
  if (COUNTS_CACHE.v && Date.now() - COUNTS_CACHE.t < 60000) return COUNTS_CACHE.v;
  const fields = Object.entries(ORDER_STATUS_Q).map(([k, q]) => `${k}: ordersCount(limit:null${q ? `, query:${JSON.stringify(q)}` : ""}){count}`).join(" ");
  const out = {};
  await Promise.all(["lb", "lbo"].map(async (k) => { const st = storeForKey(k); if (!st) return; try { const d = await storeGraphQL(st, `query{ ${fields} }`, {}); out[k] = Object.fromEntries(Object.keys(ORDER_STATUS_Q).map((x) => [x, d[x] ? d[x].count : null])); } catch (e) { out[k] = { error: e.message }; } }));
  COUNTS_CACHE.t = Date.now(); COUNTS_CACHE.v = out; return out;
}
const MONEY = `shopMoney{amount}`;
const FULL_Q = `query($id:ID!){ order(id:$id){
 id name createdAt updatedAt processedAt closedAt cancelledAt cancelReason confirmed test email phone note tags sourceName poNumber edited
 displayFinancialStatus displayFulfillmentStatus paymentGatewayNames discountCodes app{name} customAttributes{key value}
 subtotalPriceSet{${MONEY}} totalDiscountsSet{${MONEY}} totalShippingPriceSet{${MONEY}} totalTaxSet{${MONEY}} totalPriceSet{shopMoney{amount currencyCode}} totalRefundedSet{${MONEY}} totalOutstandingSet{${MONEY}} currentTotalPriceSet{${MONEY}}
 discountApplications(first:10){nodes{ __typename allocationMethod targetType value{ ... on MoneyV2{amount} ... on PricingPercentageValue{percentage}} ... on DiscountCodeApplication{code} ... on AutomaticDiscountApplication{title} ... on ManualDiscountApplication{title} ... on ScriptDiscountApplication{title} }}
 customer{ id displayName defaultEmailAddress{emailAddress} defaultPhoneNumber{phoneNumber} numberOfOrders amountSpent{amount} createdAt tags note }
 shippingAddress{ name company address1 address2 city province provinceCode zip country countryCodeV2 phone }
 billingAddress{ name company address1 address2 city provinceCode zip country phone }
 shippingLines(first:5){nodes{ title code source originalPriceSet{${MONEY}} discountedPriceSet{${MONEY}} }}
 lineItems(first:100){nodes{ id title variantTitle sku vendor quantity currentQuantity refundableQuantity unfulfilledQuantity originalUnitPriceSet{${MONEY}} discountedUnitPriceAfterAllDiscountsSet{${MONEY}} discountedTotalSet{${MONEY}} image{url(transform:{maxWidth:120})} variant{ id inventoryQuantity availableForSale } product{ id } }}
 fulfillments(first:20){ id name status displayStatus createdAt deliveredAt estimatedDeliveryAt inTransitAt location{name} trackingInfo{number url company} fulfillmentLineItems(first:50){nodes{ quantity lineItem{ title variantTitle } }} }
 refunds(first:20){ id createdAt note totalRefundedSet{${MONEY}} refundLineItems(first:50){nodes{ quantity restockType lineItem{ title variantTitle } }} }
 transactions(first:30){ id kind status gateway formattedGateway createdAt amountSet{${MONEY}} paymentDetails{ ... on CardPaymentDetails{ company number } } }
 returns(first:10){nodes{ id name status createdAt }}
 events(first:80, sortKey:CREATED_AT, reverse:true){nodes{ createdAt message appTitle }}
}}`;
async function orderFull(storeKey, idOrName) {
  const st = storeForKey(storeKey); if (!st) throw new Error("Unknown store");
  let id = String(idOrName || "");
  if (!/^gid:/.test(id)) {   // an order number → its id
    const d = await storeGraphQL(st, LIST_Q, { n: 1, after: null, q: orderSearchQ(id) });
    const o = d.orders.nodes[0]; if (!o) return { error: `Order ${idOrName} not found in ${st.brand}.` }; id = o.id;
  }
  const d = await storeGraphQL(st, FULL_Q, { id });
  const o = d.order; if (!o) return { error: "Order not found." };
  const m = (x) => (x && x.shopMoney ? Number(x.shopMoney.amount) : 0);
  let ss = null; if (shipstationConfigured()) { try { const f = await shipstationLookup(ssOrderNo(String(o.name).replace(/^#/, ""))); ss = Array.isArray(f) ? f : null; } catch (_) {} }
  let others = [];
  if (o.customer) { try { const cid = String(o.customer.id).split("/").pop(); others = ((await storeGraphQL(st, LIST_Q, { n: 10, after: null, q: `customer_id:${cid}` })).orders.nodes || []).filter((x) => x.id !== o.id).map((x) => ({ id: x.id, name: x.name, created_at: x.createdAt, total: m(x.totalPriceSet), financial: x.displayFinancialStatus, fulfillment: x.displayFulfillmentStatus, cancelled: !!x.cancelledAt })); } catch (_) {} }
  return {
    store_key: storeKey, store: st.brand, admin_url: adminOrderUrl(st, o.id), id: o.id, name: o.name,
    created_at: o.createdAt, updated_at: o.updatedAt, processed_at: o.processedAt, closed_at: o.closedAt, cancelled_at: o.cancelledAt, cancel_reason: o.cancelReason, test: o.test, confirmed: o.confirmed, edited: o.edited,
    email: o.email, phone: o.phone, note: o.note, tags: o.tags, source: o.sourceName, channel: o.app && o.app.name, po_number: o.poNumber,
    financial: o.displayFinancialStatus, fulfillment: o.displayFulfillmentStatus, gateways: o.paymentGatewayNames, discount_codes: o.discountCodes, attributes: o.customAttributes,
    currency: o.totalPriceSet.shopMoney.currencyCode,
    money: { subtotal: m(o.subtotalPriceSet), discounts: m(o.totalDiscountsSet), shipping: m(o.totalShippingPriceSet), tax: m(o.totalTaxSet), total: m(o.totalPriceSet), refunded: m(o.totalRefundedSet), outstanding: m(o.totalOutstandingSet), current_total: m(o.currentTotalPriceSet) },
    discounts: (o.discountApplications.nodes || []).map((x) => ({ kind: x.__typename.replace("DiscountApplication", ""), name: x.code || x.title || "", amount: x.value && x.value.amount != null ? Number(x.value.amount) : null, percent: x.value && x.value.percentage != null ? x.value.percentage : null, target: x.targetType })),
    customer: o.customer ? { id: o.customer.id, name: o.customer.displayName, email: o.customer.defaultEmailAddress && o.customer.defaultEmailAddress.emailAddress, phone: o.customer.defaultPhoneNumber && o.customer.defaultPhoneNumber.phoneNumber, orders: Number(o.customer.numberOfOrders || 0), spent: m({ shopMoney: o.customer.amountSpent }), since: o.customer.createdAt, tags: o.customer.tags, note: o.customer.note, admin_url: `https://admin.shopify.com/store/${String(st.domain).replace(/\.myshopify\.com$/i, "")}/customers/${String(o.customer.id).split("/").pop()}` } : null,
    shipping_address: o.shippingAddress, billing_address: o.billingAddress,
    shipping_lines: (o.shippingLines.nodes || []).map((x) => ({ title: x.title, source: x.source, price: m(x.discountedPriceSet), original: m(x.originalPriceSet) })),
    items: (o.lineItems.nodes || []).map((x) => ({ title: x.title, variant: x.variantTitle, sku: x.sku, vendor: x.vendor, quantity: x.quantity, current_quantity: x.currentQuantity, refundable: x.refundableQuantity, unfulfilled: x.unfulfilledQuantity, unit_price: m(x.originalUnitPriceSet), paid_each: m(x.discountedUnitPriceAfterAllDiscountsSet), line_total: m(x.discountedTotalSet), image: x.image && x.image.url, stock: x.variant ? x.variant.inventoryQuantity : null, available: x.variant ? x.variant.availableForSale : null })),
    fulfillments: (o.fulfillments || []).map((f) => ({ name: f.name, status: f.displayStatus || f.status, at: f.createdAt, delivered_at: f.deliveredAt, eta: f.estimatedDeliveryAt, in_transit_at: f.inTransitAt, location: f.location && f.location.name, tracking: f.trackingInfo || [], items: (f.fulfillmentLineItems.nodes || []).map((x) => ({ quantity: x.quantity, title: x.lineItem.title, variant: x.lineItem.variantTitle })) })),
    refunds: (o.refunds || []).map((r) => ({ at: r.createdAt, note: r.note, amount: m(r.totalRefundedSet), items: (r.refundLineItems.nodes || []).map((x) => ({ quantity: x.quantity, restock: x.restockType, title: x.lineItem.title, variant: x.lineItem.variantTitle })) })),
    transactions: (o.transactions || []).map((t) => ({ kind: t.kind, status: t.status, gateway: t.formattedGateway || t.gateway, at: t.createdAt, amount: m(t.amountSet), card: t.paymentDetails && t.paymentDetails.company ? `${t.paymentDetails.company} ${String(t.paymentDetails.number || "").replace(/[•\s]+/g, " ").trim()}` : null })),
    returns: (o.returns.nodes || []).map((r) => ({ name: r.name, status: r.status, at: r.createdAt })),
    events: (o.events.nodes || []).map((e) => ({ at: e.createdAt, text: String(e.message || "").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'"), app: e.appTitle })),
    shipstation: ss, other_orders: others,
  };
}
async function ssCancel(orderId) {
  const o = await ssReq("GET", `/orders/${orderId}`);
  if (!o || !o.orderId) throw new Error(`ShipStation order ${orderId} not found.`);
  if (o.orderStatus === "shipped") throw new Error(`already shipped`);
  o.orderStatus = "cancelled";
  await ssReq("POST", `/orders/createorder`, o);
  return { ok: true };
}
const CANCEL_REASONS = ["CUSTOMER", "DECLINED", "FRAUD", "INVENTORY", "OTHER", "STAFF"];
async function cancelOrder(o, { reason, refund, restock, notify, note }) {
  const st = storeByBrand(o.store);
  const r = await storeGraphQL(st, `mutation($orderId:ID!,$reason:OrderCancelReason!,$refund:Boolean!,$restock:Boolean!,$notify:Boolean,$note:String){
      orderCancel(orderId:$orderId,reason:$reason,refund:$refund,restock:$restock,notifyCustomer:$notify,staffNote:$note){ job{id} orderCancelUserErrors{field message code} userErrors{field message} } }`,
    { orderId: o.id, reason: CANCEL_REASONS.includes(String(reason || "").toUpperCase()) ? String(reason).toUpperCase() : "CUSTOMER", refund: refund !== false, restock: restock !== false, notify: !!notify, note: note || null });
  const ue = [...(r.orderCancel.orderCancelUserErrors || []), ...(r.orderCancel.userErrors || [])];
  if (ue.length) throw new Error(ue.map((x) => x.message).join("; "));
  const parts = [`Shopify ${o.name} cancelled${refund !== false ? " + refunded" : ""}${restock !== false ? ", stock returned" : ""}`];
  if (o.shipstation && o.shipstation.order_id && !o.shipstation.shipped) { try { await ssCancel(o.shipstation.order_id); parts.push("ShipStation cancelled ✅"); } catch (e) { parts.push(`ShipStation ✖ ${e.message} — cancel it there by hand`); } }
  return { note: parts.join(" · ") };
}
// mode: "full" (everything still refundable, incl. shipping) | "items" (chosen line items, + shipping if asked) | "amount" (a dollar figure, no line items)
async function refundOrder(o, { mode, items, amount, shipping, note, notify, restock }) {
  const st = storeByBrand(o.store);
  const lineArgs = mode === "items" ? (items || []).filter((i) => i.line_item_id && Number(i.quantity) > 0).map((i) => ({ lineItemId: i.line_item_id, quantity: Number(i.quantity), restockType: restock === false ? "NO_RESTOCK" : "RETURN" })) : [];
  if (mode === "items" && !lineArgs.length) throw new Error("Pick at least one item to refund.");
  const sq = await storeGraphQL(st, `query($id:ID!,$li:[RefundLineItemInput!],$full:Boolean,$ship:Boolean){ order(id:$id){ suggestedRefund(refundLineItems:$li,suggestFullRefund:$full,refundShipping:$ship){
      amountSet{shopMoney{amount currencyCode}} maximumRefundableSet{shopMoney{amount}} shipping{amountSet{shopMoney{amount}}}
      suggestedTransactions{ gateway kind amountSet{shopMoney{amount currencyCode}} parentTransaction{id} }
      refundLineItems{ lineItem{id} quantity restockType } } } }`,
    { id: o.id, li: mode === "items" ? lineArgs : null, full: mode === "full", ship: (mode === "full" || (mode === "items" && shipping)) ? true : null });
  const sr = sq.order && sq.order.suggestedRefund;
  if (!sr) throw new Error("Shopify returned no refund suggestion for this order.");
  const max = Number(sr.maximumRefundableSet.shopMoney.amount);
  let target = mode === "amount" ? Number(amount) : Number(sr.amountSet.shopMoney.amount);
  if (!(target > 0)) throw new Error("Refund amount must be more than $0.");
  if (target > max + 0.009) throw new Error(`Only $${max.toFixed(2)} is still refundable on ${o.name}.`);
  const txs = (sr.suggestedTransactions || []).filter((t) => t.parentTransaction && t.parentTransaction.id);
  if (!txs.length) throw new Error("No refundable payment found on this order (was it paid, or already fully refunded?).");
  // Spread the target across the suggested transactions (normally there is one).
  let left = target; const transactions = [];
  for (const t of txs) { const a = Math.min(left, Number(t.amountSet.shopMoney.amount) || left); if (a <= 0) continue; transactions.push({ orderId: o.id, gateway: t.gateway, kind: "REFUND", amount: a.toFixed(2), parentId: t.parentTransaction.id }); left -= a; if (left <= 0.001) break; }
  if (left > 0.01) throw new Error(`Could only place $${(target - left).toFixed(2)} of $${target.toFixed(2)} against the original payment.`);
  const input = { orderId: o.id, note: note || null, notify: !!notify, transactions };
  if (mode !== "amount") { input.refundLineItems = (sr.refundLineItems || []).map((x) => ({ lineItemId: x.lineItem.id, quantity: x.quantity, restockType: restock === false ? "NO_RESTOCK" : (x.restockType && x.restockType !== "NO_RESTOCK" ? x.restockType : "RETURN") })); if (sr.shipping && Number(sr.shipping.amountSet.shopMoney.amount) > 0) input.shipping = { fullRefund: true }; }
  // Shopify (API 2026-04+) requires an idempotency key on refunds. Same refund retried the same day = same key, so a retry
  // after a timeout can never refund twice. Older API versions don't know the directive, so fall back without it.
  const idemKey = require("crypto").createHash("sha256").update(JSON.stringify(input) + new Date().toISOString().slice(0, 10)).digest("hex").slice(0, 32);
  const RQ = (d) => `mutation($input:RefundInput!){ refundCreate(input:$input)${d} { refund{ id totalRefundedSet{shopMoney{amount currencyCode}} } userErrors{field message} } }`;
  let r;
  try { r = await storeGraphQL(st, RQ(` @idempotent(key: "${idemKey}")`), { input }); }
  catch (e) { if (!/idempotent/i.test(e.message) || /required/i.test(e.message)) throw e; r = await storeGraphQL(st, RQ(""), { input }); }
  const ue = r.refundCreate.userErrors; if (ue && ue.length) throw new Error(ue.map((x) => x.message).join("; "));
  const done = Number(r.refundCreate.refund.totalRefundedSet.shopMoney.amount);
  return { note: `Refunded $${done.toFixed(2)} on ${o.name}${mode === "items" ? ` (${lineArgs.length} item line${lineArgs.length === 1 ? "" : "s"}${shipping ? " + shipping" : ""})` : mode === "full" ? " (full refund)" : ""}${notify ? " · customer emailed by Shopify" : ""}`, amount: done };
}
async function shopifyProposeCancel(input) {
  if (!input.order) return { error: "Provide the order number." };
  const o = await orderDetail(input.order);
  if (o.error || o.note) return o;
  if (!o.can_cancel) return { note: `Order ${o.name} can't be cancelled — it is ${o.cancelled_at ? "already cancelled" : "already fulfilled/shipped"}. Offer a return instead; do not promise a cancellation.` };
  const refund = input.refund !== false;
  await stageAction({ kind: "shopify_propose_cancel", input, title: `Cancel order ${o.name} — ${o.store}`, ticketId: input.ticket_id,
    summary: `🛑 Cancel ${o.name} ($${o.total.toFixed(2)}, ${o.items.length} item line${o.items.length === 1 ? "" : "s"}) → ${o.email || "?"}${refund ? "\nRefund the payment in full and return stock" : "\nNO refund (cancel only)"}${input.reason ? `\nReason: ${input.reason}` : ""}`,
    exec: async () => await cancelOrder(o, { reason: input.reason_code || "CUSTOMER", refund, restock: true, notify: false, note: input.reason || `Requested via ticket ${input.ticket_id || "?"}` }) });
  return { ok: true, staged: true, note: `Staged a cancellation of ${o.name}${refund ? " with a full refund" : ""} for Jose's approval. Nothing happens until he clicks Apply — tell the customer we're taking care of the cancellation; do NOT say it's done or that the refund has been issued.` };
}
// Change the email on an order (Shopify + ShipStation) so order and shipping emails go to the right inbox.
async function shopifyProposeEmailChange(input) {
  if (!input.order) return { error: "Provide the order number." };
  const email = String(input.email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return { error: "Provide a valid new email address." };
  const o = await orderDetail(input.order);
  if (o.error || o.note) return o;
  if (String(o.email || "").toLowerCase() === email) return { note: `Order ${o.name} already uses ${email} — nothing to change.` };
  const st = storeByBrand(o.store);
  await stageAction({ kind: "shopify_propose_email_change", input, title: `Email change — order ${o.name} (${o.store})`, ticketId: input.ticket_id,
    summary: `✉️ Change the email on ${o.name}
From: ${o.email || "(none)"}
To: ${email}`,
    exec: async () => {
      const parts = [];
      const m = await storeGraphQL(st, `mutation($input:OrderInput!){orderUpdate(input:$input){order{id email} userErrors{field message}}}`, { input: { id: o.id, email } });
      const ue = m.orderUpdate.userErrors; if (ue && ue.length) throw new Error(ue.map((x) => x.message).join("; "));
      parts.push(`Shopify ${o.name} → ${email} ✅`);
      if (shipstationConfigured()) {
        try {
          const fresh = await shipstationLookup(ssOrderNo(o.name));
          const so = Array.isArray(fresh) ? fresh.find((x) => x.order_id) : null;
          if (so) { await ssUpdateEmail(so.order_id, email); parts.push(`ShipStation ${so.order_number} ✅`); }
          else parts.push("ShipStation ⏳ not synced yet — it will import the new email");
        } catch (e) { parts.push(`ShipStation ✖ ${e.message}`); }
      }
      return { note: parts.join(" · ") };
    } });
  return { ok: true, staged: true, note: `Staged the email change on ${o.name} (${o.email || "none"} → ${email}) for Jose's one-click approval. Tell the customer we're updating it so future order and shipping emails go to ${email}; don't say it's already done.` };
}
async function shopifyProposeRefund(input) {
  if (!input.order) return { error: "Provide the order number." };
  // Out-of-stock refunds never restock: the item isn't on the shelf, so putting it back would make it sellable again.
  let oos = input.restock === false;
  if (!oos && input.ticket_id) { try { const t = (await db(`SELECT tags FROM hd_tickets WHERE id=$1`, [String(input.ticket_id)])).rows[0]; oos = !!(t && (t.tags || []).some((g) => /^oos/.test(g))); } catch (_) {} }
  if (!oos && /out[- ]of[- ]stock|\boos\b/i.test(String(input.reason || ""))) oos = true;
  const o = await orderDetail(input.order);
  if (o.error || o.note) return o;
  if (!o.can_refund) return { note: `Order ${o.name} has nothing left to refund ($${o.refunded.toFixed(2)} of $${o.total.toFixed(2)} already refunded${o.cancelled_at ? "; order is cancelled" : ""}).` };
  const mode = input.amount ? "amount" : (Array.isArray(input.items) && input.items.length ? "items" : "full");
  let items = [];
  if (mode === "items") {
    items = input.items.map((it) => { const m = o.items.find((x) => (it.sku && x.sku === it.sku) || (it.title && x.title.toLowerCase() === String(it.title).toLowerCase())); return m ? { line_item_id: m.id, quantity: Math.min(Number(it.quantity) || m.refundable_quantity || 1, m.refundable_quantity || 1), title: m.title } : null; }).filter(Boolean);
    if (!items.length) return { error: "None of those items matched the order's line items — pass the exact sku or title from shopify_lookup_order." };
  }
  const what = mode === "amount" ? `$${Number(input.amount).toFixed(2)}` : mode === "items" ? items.map((i) => `${i.quantity}× ${i.title}`).join(", ") + (input.shipping ? " + shipping" : "") : `the full remaining amount ($${(o.total - o.refunded).toFixed(2)})`;
  await stageAction({ kind: "shopify_propose_refund", input, title: `Refund — order ${o.name} (${o.store})`, ticketId: input.ticket_id,
    summary: `💸 Refund ${what} to the original payment → ${o.email || "?"}${oos ? "\nNo restock (out of stock)" : ""}${input.reason ? `\nReason: ${input.reason}` : ""}`,
    exec: async () => await refundOrder(o, { mode, items, amount: input.amount, shipping: !!input.shipping, note: input.reason || `Requested via ticket ${input.ticket_id || "?"}`, notify: false, restock: oos ? false : input.restock !== false }) });
  return { ok: true, staged: true, note: `Staged a refund of ${what} on ${o.name} for Jose's approval. It will NOT be issued until he clicks Apply — tell the customer the refund is being processed and takes 5–10 business days to appear; do NOT say it has been issued.` };
}

/* ---- Shipment watch. Two lists, one scan of every shipped order since STUCK_SINCE (every 6 hours or on demand):
 *   never_scanned — Shopify still says "Tracking added": a label exists but the carrier has never scanned it, for STUCK_DAYS+.
 *   undelivered   — the order is UNDELIVERED_DAYS+ old and Shopify has no delivery on record (moving or not).
 * Rows are worked in the app (contacted / resolved / ignored) and close themselves when Shopify sees movement
 * (never_scanned) or delivery (both). ---- */
const STUCK_DAYS = Number(process.env.STUCK_DAYS) || 4;
const UNDELIVERED_DAYS = Number(process.env.UNDELIVERED_DAYS) || 15;
const STUCK_SINCE = process.env.STUCK_SINCE || "2026-06-01";   // never track anything ordered before this date
const NO_MOVEMENT = new Set(["FULFILLED", "LABEL_PRINTED", "LABEL_PURCHASED", "SUBMITTED", "MARKED_AS_FULFILLED"]);
const STUCK_QUERY = `query($q:String!,$after:String){ orders(first:50, after:$after, query:$q, sortKey:CREATED_AT, reverse:true){
  pageInfo{ hasNextPage endCursor }
  edges{ node{ id name createdAt email customer{ displayName } shippingAddress{ city provinceCode }
    fulfillments(first:5){ id status displayStatus createdAt updatedAt inTransitAt deliveredAt estimatedDeliveryAt trackingInfo{ number url company } } } } } }`;
async function upsertWatch(kind, st, n, f, t) {
  await db(`INSERT INTO hd_stuck (id, kind, store, order_name, order_id, customer_name, customer_email, city, tracking, tracking_url, carrier, display_status, tracking_added_at, order_created_at, in_transit_at, estimated_delivery_at, last_update_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
            ON CONFLICT (id, kind) DO UPDATE SET display_status=EXCLUDED.display_status, tracking=EXCLUDED.tracking, tracking_url=EXCLUDED.tracking_url, carrier=EXCLUDED.carrier,
              in_transit_at=EXCLUDED.in_transit_at, estimated_delivery_at=EXCLUDED.estimated_delivery_at, last_update_at=EXCLUDED.last_update_at, last_seen=now()`,
    [f.id, kind, st.brand, n.name, n.id, (n.customer && n.customer.displayName) || null, n.email || null, [n.shippingAddress && n.shippingAddress.city, n.shippingAddress && n.shippingAddress.provinceCode].filter(Boolean).join(", ") || null,
     t.number, t.url || null, t.company || null, f.displayStatus || null, f.createdAt, n.createdAt, f.inTransitAt || null, f.estimatedDeliveryAt || null, f.updatedAt || null]);
}
async function closeWatch(id, kind, why, status, extra = {}) {
  await db(`UPDATE hd_stuck SET moved_at=COALESCE(moved_at, now()), display_status=$3, last_seen=now(), delivered_at=COALESCE(delivered_at,$5),
              state=CASE WHEN state IN ('open','contacted') THEN 'resolved' ELSE state END,
              note=COALESCE(note,'') || CASE WHEN state IN ('open','contacted') THEN ' · ' || $4 ELSE '' END
            WHERE id=$1 AND kind=$2 AND moved_at IS NULL`, [id, kind, status, why, extra.delivered_at || null]).catch(() => {});
}
async function scanStuck() {
  const since = STUCK_SINCE;
  const stuckCut = Date.now() - STUCK_DAYS * 864e5, oldCut = Date.now() - UNDELIVERED_DAYS * 864e5;
  let scanned = 0, never = 0, undelivered = 0, errors = [];
  for (const st of STORES) {
    let after = null, pages = 0;
    try {
      do {
        const d = await storeGraphQL(st, STUCK_QUERY, { q: `fulfillment_status:shipped created_at:>=${since}`, after });
        const o = d.orders; pages++;
        for (const e of o.edges || []) {
          const n = e.node; scanned++;
          if (new Date(n.createdAt) < new Date(STUCK_SINCE)) continue;
          for (const f of n.fulfillments || []) {
            const t = (f.trackingInfo || [])[0];
            if (!t || !t.number || f.status !== "SUCCESS") continue;
            const ds = String(f.displayStatus || "").toUpperCase();
            const delivered = !!f.deliveredAt || ds === "DELIVERED" || ds === "PICKED_UP";
            const voided = ds === "CANCELED" || ds === "LABEL_VOIDED";
            if (delivered || voided) { const why = delivered ? `delivered (${f.deliveredAt ? bzDay(f.deliveredAt) : ds})` : `label ${ds.toLowerCase().replace("_", " ")}`; await closeWatch(f.id, "never_scanned", why, ds, { delivered_at: f.deliveredAt }); await closeWatch(f.id, "undelivered", why, ds, { delivered_at: f.deliveredAt }); continue; }
            const moved = !!f.inTransitAt || !NO_MOVEMENT.has(ds);
            if (moved) await closeWatch(f.id, "never_scanned", `moved on its own (${ds})`, ds);
            else if (new Date(f.createdAt).getTime() <= stuckCut) { await upsertWatch("never_scanned", st, n, f, t); never++; }
            if (new Date(n.createdAt).getTime() <= oldCut) { await upsertWatch("undelivered", st, n, f, t); undelivered++; }
          }
        }
        after = o.pageInfo && o.pageInfo.hasNextPage ? o.pageInfo.endCursor : null;
      } while (after && pages < 150);
    } catch (e) { errors.push(`${st.brand}: ${e.message}`); console.error(`shipment scan ${st.brand}:`, e.message); }
  }
  try { await db(`DELETE FROM hd_stuck WHERE order_created_at < $1`, [STUCK_SINCE]); } catch (_) {}
  try { await core.syncSet("stuck_scan", String(never + undelivered), { at: new Date().toISOString(), scanned, stuck: never, never_scanned: never, undelivered, errors }); } catch (_) {}
  console.log(`📦⏳ shipment scan: ${scanned} shipped orders checked · ${never} never scanned (${STUCK_DAYS}+ d) · ${undelivered} not delivered (${UNDELIVERED_DAYS}+ d)${errors.length ? ` · errors: ${errors.join(" | ")}` : ""}`);
  let verify = null; try { verify = await verifyWatch(); } catch (e) { console.error("carrier check:", e.message); }
  await core.audit({ kind: "shipment-scan", detail: `${scanned} orders · ${never} never scanned · ${undelivered} not delivered${verify ? ` · carrier: ${verify.checked} checked, ${verify.delivered} delivered` : ""}`, who: "system" });
  return { scanned, stuck: never, never_scanned: never, undelivered, errors, verify };
}
async function listStuck(state, kind = "never_scanned") {
  kind = kind === "undelivered" ? "undelivered" : "never_scanned";
  const where = state && state !== "all" ? `WHERE kind=$2 AND state=$1` : `WHERE kind=$1 AND state IN ('open','contacted')`;
  const args = state && state !== "all" ? [state, kind] : [kind];
  const r = await db(`SELECT *, EXTRACT(EPOCH FROM (now() - tracking_added_at))/86400 AS days, EXTRACT(EPOCH FROM (now() - order_created_at))/86400 AS order_days,
                             (SELECT count(*)::int FROM hd_stuck x WHERE x.id = hd_stuck.id AND x.kind='never_scanned' AND x.state IN ('open','contacted')) AS also_never_scanned
                        FROM hd_stuck ${where} ORDER BY order_created_at ASC`, args);
  const counts = (await db(`SELECT state, count(*)::int AS n FROM hd_stuck WHERE kind=$1 GROUP BY state`, [kind])).rows.reduce((a, x) => (a[x.state] = x.n, a), {});
  const last = await core.syncGet("stuck_scan");
  return { kind, items: r.rows.map((x) => ({ ...x, days: Math.floor(Number(x.days)), order_days: Math.floor(Number(x.order_days)), also_never_scanned: x.also_never_scanned > 0 })), counts, last_scan: last ? last.state : null, threshold_days: kind === "undelivered" ? UNDELIVERED_DAYS : STUCK_DAYS, since: STUCK_SINCE, carrier_api: !!SS_V2_KEY && !(lastVerify && lastVerify.carrier_api_error), carrier_api_error: lastVerify ? lastVerify.carrier_api_error : null, repair_blocked: fixTrackingBlocked };
}
async function stuckCounts() {
  const r = (await db(`SELECT kind, count(*)::int AS n FROM hd_stuck WHERE state IN ('open','contacted') GROUP BY kind`)).rows;
  return r.reduce((a, x) => (a[x.kind] = x.n, a), { never_scanned: 0, undelivered: 0 });
}
async function setStuckState(id, state, who, note, kind) {
  if (!["open", "contacted", "resolved", "ignored"].includes(state)) throw new Error("bad state");
  const r = await db(`UPDATE hd_stuck SET state=$2, state_by=$3, state_at=now(), note=COALESCE($4, note) WHERE id=$1 AND kind=$5 RETURNING order_name`, [id, state, who, note || null, kind === "undelivered" ? "undelivered" : "never_scanned"]);
  if (!r.rows.length) throw new Error("not found");
  return { ok: true };
}
// Open a ticket with the customer about the package and send the first email from the brand mailbox.
async function emailStuckCustomer(id, who, text, kind) {
  kind = kind === "undelivered" ? "undelivered" : "never_scanned";
  const s = (await db(`SELECT * FROM hd_stuck WHERE id=$1 AND kind=$2`, [id, kind])).rows[0];
  if (!s) throw new Error("not found");
  if (!s.customer_email) throw new Error("no customer email on this order");
  const mailbox = mailboxForBrand(s.store);
  if (!mailbox) throw new Error(`no mailbox for ${s.store}`);
  const subject = `An update on your ${s.store} order ${s.order_name}`;
  const r = await core.sendNewEmail({ mailbox, to: s.customer_email, subject, text, who, tags: ["stuck-package"], name: s.customer_name });
  await db(`UPDATE hd_stuck SET state='contacted', state_by=$2, state_at=now(), ticket_id=$3 WHERE id=$1`, [id, who, r.ticket_id]);   // both kinds, same package
  return { ok: true, ticket_id: r.ticket_id };
}
/* ---- Why Shopify's "Tracking added" can lie, and what we do about it.
 * Shopify only follows a shipment when it recognises the carrier on the fulfillment (USPS, UPS, FedEx, DHL… by exact
 * name) or the label was bought through Shopify Shipping. ShipStation-created fulfillments often carry a company
 * Shopify doesn't follow ("Stamps.com", "Other", blank) — then Shopify never asks the carrier, the status stays
 * "Tracking added" forever, and the package may well be delivered. Two remedies:
 *   1. Ask the carrier directly through ShipStation's tracking API (needs SHIPSTATION_V2_KEY) — the source of truth.
 *   2. Repair the fulfillment in Shopify (set company to the real carrier) so Shopify starts following it — needs
 *      the write_fulfillments scope on the Emily app.                                                              */
const SHOPIFY_TRACKS = /^(usps|ups|fedex|dhl( express| ecommerce)?|canada post|australia post|royal mail|purolator|ontrac|lasership|gls|dpd|amazon logistics)$/i;
function carrierFromNumber(n) {
  const x = String(n || "").replace(/\s+/g, "");
  if (/^1Z[0-9A-Z]{16}$/i.test(x)) return { name: "UPS", v2: "ups" };
  if (/^(9[2345]\d{18,24}|9400\d{16,18}|82\d{8}|[A-Z]{2}\d{9}US)$/i.test(x)) return { name: "USPS", v2: process.env.SHIPSTATION_USPS_CODE || "stamps_com" };
  if (/^(\d{12}|\d{15}|\d{20}|96\d{20})$/.test(x)) return { name: "FedEx", v2: "fedex" };
  if (/^\d{10}$/.test(x) || /^JD\d{18}$/i.test(x)) return { name: "DHL Express", v2: "dhl_express" };
  return null;
}
const SS_V2_KEY = process.env.SHIPSTATION_V2_KEY || "";
const ssV2 = async (pathname) => {
  const r = await fetch(`https://api.shipstation.com${pathname}`, { headers: { "API-Key": SS_V2_KEY, Accept: "application/json" } });
  const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : {}; } catch { j = { raw: t.slice(0, 200) }; }
  if (!r.ok) { const msg = (j && j.errors && j.errors[0] && j.errors[0].message) || t.slice(0, 160); const e = new Error(`ShipStation ${r.status}: ${msg}`); e.status = r.status; e.plan = /billing plan|required features/i.test(msg); throw e; }
  return j;
};
function shapeTrack(j) {
  const ev = (j.events || [])[0] || null;
  const code = String(j.status_code || "").toUpperCase();   // AC accepted · IT in transit · DE delivered · EX exception · UN unknown · NY not yet in system · AT attempted · SP available for pickup
  return { code, description: j.status_description || j.carrier_status_description || code, delivered: code === "DE" || !!j.actual_delivery_date, delivered_at: j.actual_delivery_date || null, estimated: j.estimated_delivery_date || null,
           last_event: ev ? { at: ev.occurred_at, desc: ev.description || ev.carrier_status_description, where: [ev.city_locality, ev.state_province].filter(Boolean).join(", ") } : null,
           // "moving" means a real transit scan. An acceptance scan (AC) only proves the carrier took the package — if nothing follows, it's still stuck.
           moving: ["IT", "AT", "SP"].includes(code), accepted_only: code === "AC", not_in_system: code === "NY" || code === "UN" };
}
let trackRoute = null;   // "tracking" | "label" — remembered once we know which endpoint the plan allows
let trackDiagLogged = false;
// Track a package. Route 1 (any number) is a paid add-on on some ShipStation plans; route 2 (labels created in this
// account) is included with API access, and every label we care about came from this account.
async function ssV2Track(carrierCode, number) {
  if (!SS_V2_KEY) return null;
  const diag = [];
  if (trackRoute !== "label") {
    try { const j = await ssV2(`/v2/tracking?carrier_code=${encodeURIComponent(carrierCode)}&tracking_number=${encodeURIComponent(number)}`); trackRoute = "tracking"; diag.push("tracking endpoint: ok"); if (!trackDiagLogged) { trackDiagLogged = true; console.log(`📦🔎 carrier route: ${diag.join(" · ")}`); } return shapeTrack(j); }
    catch (e) { diag.push(`tracking endpoint: ${e.message}`); if (!(e.status === 401 || e.status === 403 || e.plan)) { if (!trackDiagLogged) { trackDiagLogged = true; console.log(`📦🔎 carrier route: ${diag.join(" · ")}`); } throw e; } }
  }
  // find the label by tracking number, then track the label
  let labels;
  try { labels = await ssV2(`/v2/labels?tracking_number=${encodeURIComponent(number)}&page_size=5`); diag.push(`labels lookup: ${(labels.labels || []).length} found`); }
  catch (e) { diag.push(`labels lookup: ${e.message}`); if (!trackDiagLogged) { trackDiagLogged = true; console.log(`📦🔎 carrier route: ${diag.join(" · ")}`); } throw e; }
  const lab = (labels.labels || []).find((l) => String(l.tracking_number) === String(number) && l.status !== "voided") || (labels.labels || [])[0];
  if (!lab) { if (!trackDiagLogged) { trackDiagLogged = true; console.log(`📦🔎 carrier route: ${diag.join(" · ")}`); } const e = new Error("no label with that tracking number in this ShipStation account"); e.nolabel = true; throw e; }
  try { const j = await ssV2(`/v2/labels/${encodeURIComponent(lab.label_id)}/track`); trackRoute = "label"; diag.push(`label track: ok (${j.status_code || "?"})`); if (!trackDiagLogged) { trackDiagLogged = true; console.log(`📦🔎 carrier route: ${diag.join(" · ")}`); } return shapeTrack(j); }
  catch (e) { diag.push(`label track: ${e.message}`); if (!trackDiagLogged) { trackDiagLogged = true; console.log(`📦🔎 carrier route: ${diag.join(" · ")}`); } throw e; }
}
async function shopifyFixTracking(st, fulfillmentId, company, number, url) {
  const d = await storeGraphQL(st, `mutation($id:ID!,$t:FulfillmentTrackingInput!){ fulfillmentTrackingInfoUpdate(fulfillmentId:$id, trackingInfoInput:$t, notifyCustomer:false){ fulfillment{ id trackingInfo{ company number } } userErrors{ field message } } }`,
    { id: fulfillmentId, t: { company, number, url: url || null } });
  const ue = d.fulfillmentTrackingInfoUpdate.userErrors; if (ue && ue.length) throw new Error(ue.map((x) => x.message).join("; "));
  return true;
}
let lastVerify = null;
let fixTrackingBlocked = null;   // set to the reason once Shopify refuses (missing scope) so we don't retry every row
// Cross-check every open row with the carrier and, where allowed, repair Shopify's carrier field.
async function verifyWatch() {
  try { const fx = await db(`UPDATE hd_stuck SET state='open', moved_at=NULL, note=regexp_replace(note, ' · carrier shows movement \\((Accepted|USPS in possession[^)]*|Acceptance[^)]*|AC)\\)', '', 'gi')
                             WHERE kind='never_scanned' AND state='resolved' AND note ~* 'carrier shows movement \\((Accepted|USPS in possession|Acceptance|AC)' AND (display_status IS NULL OR display_status NOT IN ('IN_TRANSIT','DELIVERED','OUT_FOR_DELIVERY','ATTEMPTED_DELIVERY'))`);
        if (fx.rowCount) console.log(`📦🔎 reopened ${fx.rowCount} package(s) that had only an acceptance scan`); } catch (_) {}
  const rows = (await db(`SELECT * FROM hd_stuck WHERE state IN ('open','contacted') ORDER BY order_created_at ASC`)).rows;
  let checked = 0, delivered = 0, fixed = 0, apiError = null; const fixedIds = new Set(), asked = new Map();
  for (const r of rows) {
    const guess = carrierFromNumber(r.tracking);
    const company = String(r.carrier || "").trim();
    const trackable = SHOPIFY_TRACKS.test(company);
    let note = trackable ? null : `Its carrier is "${company || "blank"}", which Shopify doesn't recognise${guess ? ` (number looks like ${guess.name})` : ""}.`;
    // 2) repair in Shopify (once per fulfillment; both kinds share it)
    if (!trackable && guess && !r.tracking_fixed_at && !fixedIds.has(r.id) && !fixTrackingBlocked) {
      fixedIds.add(r.id);
      const st = storeByBrand(r.store);
      try { await shopifyFixTracking(st, r.id, guess.name, r.tracking, r.tracking_url || null); await db(`UPDATE hd_stuck SET tracking_fixed_at=now(), shopify_trackable=true WHERE id=$1`, [r.id]); fixed++; note = `Carrier corrected to ${guess.name} in Shopify — Shopify will start updating this shipment.`; }
      catch (e) { if (/access|scope|permission|forbidden|401|403/i.test(e.message)) { fixTrackingBlocked = e.message; console.error(`shipment repair blocked — add the write_fulfillments scope to the Emily Shopify app: ${e.message}`); } else console.error(`shipment repair ${r.order_name}: ${e.message}`); }
    }
    if (!trackable && fixTrackingBlocked && !r.tracking_fixed_at) note += " Add the write_fulfillments scope to the Emily Shopify app and Buzzin will fix this automatically.";
    // 1) ask the carrier
    let cs = null;
    if (SS_V2_KEY && guess) {
      try { if (apiError) throw new Error(apiError); cs = asked.has(r.id) ? asked.get(r.id) : await ssV2Track(guess.v2, r.tracking); if (!asked.has(r.id)) { asked.set(r.id, cs); checked++; } }
      catch (e) { if (!apiError) console.error(`carrier check ${r.order_name}: ${e.message}`); if (!e.nolabel && /401|403|billing plan|unauthori/i.test(e.message)) apiError = /billing plan|required features/i.test(e.message) ? "ShipStation says the tracking API isn't included in your plan (\"upgrade your billing plan or add required features\")." : `ShipStation rejected the V2 key (${e.message.slice(0, 120)})`; }
    }
    if (cs) {
      const lastAt = cs.last_event && cs.last_event.at ? new Date(cs.last_event.at) : null;
      const quietDays = lastAt ? Math.floor((Date.now() - lastAt.getTime()) / 864e5) : null;
      const status = cs.delivered ? `Delivered${cs.delivered_at ? " " + bzDay(cs.delivered_at) : ""}`
                   : cs.accepted_only ? `Accepted by carrier${lastAt ? " " + bzDay(lastAt) : ""} — no movement since${quietDays != null ? ` (${quietDays} d)` : ""}`
                   : cs.not_in_system ? "Not in carrier's system yet"
                   : `${cs.description || cs.code}${quietDays != null && quietDays >= 3 ? ` — no scan for ${quietDays} d` : ""}`;
      await db(`UPDATE hd_stuck SET carrier_status=$2, carrier_status_at=$3, carrier_checked_at=now(), carrier_note=$4, shopify_trackable=COALESCE(shopify_trackable,$5) WHERE id=$1`,
        [r.id, status, cs.last_event ? cs.last_event.at : (cs.delivered_at || null), [note, cs.last_event ? `${cs.last_event.desc}${cs.last_event.where ? " · " + cs.last_event.where : ""}` : null].filter(Boolean).join(" "), trackable]);
      if (cs.delivered) { delivered++; await closeWatch(r.id, "never_scanned", `carrier says delivered${cs.delivered_at ? " " + bzDay(cs.delivered_at) : ""}`, "DELIVERED", { delivered_at: cs.delivered_at }); await closeWatch(r.id, "undelivered", `carrier says delivered${cs.delivered_at ? " " + bzDay(cs.delivered_at) : ""}`, "DELIVERED", { delivered_at: cs.delivered_at }); }
      else if (cs.moving) await closeWatch(r.id, "never_scanned", `carrier shows movement (${cs.description || cs.code})`, "IN_TRANSIT");
    } else {
      await db(`UPDATE hd_stuck SET carrier_note=$2, shopify_trackable=COALESCE(shopify_trackable,$3), carrier_checked_at=CASE WHEN $4 THEN carrier_checked_at ELSE now() END WHERE id=$1`, [r.id, note, trackable, !!SS_V2_KEY]);
    }
  }
  console.log(`📦🔎 carrier check: ${rows.length} open · ${checked} asked the carrier${SS_V2_KEY ? (apiError ? ` (${apiError})` : "") : " (SHIPSTATION_V2_KEY not set — skipped)"} · ${delivered} actually delivered · ${fixed} carrier fields repaired in Shopify`);
  const out = { open: rows.length, checked, delivered, fixed, carrier_api: !!SS_V2_KEY && !apiError, carrier_api_error: apiError, repair_blocked: fixTrackingBlocked };
  lastVerify = out;
  return out;
}

/* ---- Offers for a stuck / undelivered package: a replacement (after a live stock check) or store credit for the
 * order plus a bonus. Each builds an editable draft; sending opens a ticket from the brand mailbox. ---- */
const CREDIT_BONUS_PCT = Number(process.env.STUCK_CREDIT_BONUS_PCT) || 15;
const usd = (n) => `$${Number(n || 0).toFixed(2)}`;
async function stuckOptions(id, kind) {
  kind = kind === "undelivered" ? "undelivered" : "never_scanned";
  const s = (await db(`SELECT * FROM hd_stuck WHERE id=$1 AND kind=$2`, [id, kind])).rows[0];
  if (!s) throw new Error("not found");
  const o = await orderDetail(s.order_name);
  if (o.error || o.note) throw new Error(o.error || o.note);
  // live stock per line: the variant's availableForSale plus, when we can read it, the sellable quantity
  const items = [];
  for (const it of o.items) {
    let qty = null;
    try { if (it.sku) { const r = await shopifyCheckStock(it.sku, o.store); const v = Array.isArray(r) ? r.flatMap((p) => p.variants || []).find((x) => x.sku === it.sku) : null; if (v && typeof v.qty === "number") qty = v.qty; else if (v) qty = v.in_stock ? it.quantity : 0; } } catch (_) {}
    items.push({ title: it.title, variant: it.variant, sku: it.sku, quantity: it.quantity, in_stock: qty != null ? qty >= it.quantity : it.in_stock !== false, available: qty });
  }
  const inStock = items.filter((i) => i.in_stock), out = items.filter((i) => !i.in_stock);
  const base = Number(o.total || 0), bonus = Math.round(base * CREDIT_BONUS_PCT) / 100, total = Math.round((base + bonus) * 100) / 100;
  const first = String(s.customer_name || o.customer || "").split(" ")[0] || "there";
  const why = kind === "undelivered" ? `it left us on ${new Date(s.tracking_added_at).toLocaleDateString("en-US", { month: "long", day: "numeric" })} but ${s.carrier || "the carrier"}'s tracking still doesn't show it delivered` : `a shipping label was created but ${s.carrier || "the carrier"}'s tracking never showed it moving`;
  const list = (arr) => arr.map((i) => `  • ${i.quantity}× ${i.title}${i.variant ? ` (${i.variant})` : ""}`).join("\n");
  const replacementDraft = inStock.length
    ? `Hi ${first},\n\nWe've been keeping an eye on your order ${o.name} — ${why}, and we don't want you waiting any longer.\n\nWe'd like to send you a replacement right away, at no charge:\n${list(inStock)}\n${out.length ? `\nUnfortunately these are no longer in stock, so we'll refund them to your original payment:\n${list(out)}\n` : ""}\nJust reply "yes" and we'll get the replacement out on the next shipping day and send you new tracking. If you'd rather have a refund instead, tell us and we'll take care of that.\n\nSorry for the trouble, and thank you for your patience.\n\n— The ${o.store} Team`
    : `Hi ${first},\n\nWe've been keeping an eye on your order ${o.name} — ${why}, and we don't want you waiting any longer.\n\nUnfortunately the items on your order are no longer in stock, so we can't send a replacement. We'd like to make it right another way: a full refund to your original payment, or store credit for the order (${usd(base)}) plus an extra ${CREDIT_BONUS_PCT}% (${usd(total)} total) to use on anything you like.\n\nJust reply with which you'd prefer.\n\nSorry for the trouble, and thank you for your patience.\n\n— The ${o.store} Team`;
  const creditDraft = (issued) => `Hi ${first},\n\nWe've been keeping an eye on your order ${o.name} — ${why}, and we don't want you waiting any longer.\n\n${issued ? `We've added store credit to your account for the full order (${usd(base)}) plus an extra ${CREDIT_BONUS_PCT}% for the trouble — ${usd(total)} in total. It's on your ${o.store} account now and applies automatically at checkout when you're signed in with this email.` : `We'd like to offer you store credit for the full order (${usd(base)}) plus an extra ${CREDIT_BONUS_PCT}% for the trouble — ${usd(total)} in total, added to your ${o.store} account to use on anything you like. Just reply "yes" and it'll be on your account the same day.`}\n\nIf the package does turn up, keep it with our compliments.\n\nSorry for the trouble, and thank you for your patience.\n\n— The ${o.store} Team`;
  return { order: { name: o.name, store: o.store, total: base, currency: o.currency, email: o.email || s.customer_email, customer: o.customer || s.customer_name }, items, all_in_stock: !out.length, any_in_stock: !!inStock.length,
           credit: { base, bonus_pct: CREDIT_BONUS_PCT, bonus, total }, drafts: { replacement: replacementDraft, credit_offer: creditDraft(false), credit_issued: creditDraft(true) } };
}
async function stuckOffer(id, kind, { type, text, issue_now, who }) {
  kind = kind === "undelivered" ? "undelivered" : "never_scanned";
  const s = (await db(`SELECT * FROM hd_stuck WHERE id=$1 AND kind=$2`, [id, kind])).rows[0];
  if (!s) throw new Error("not found");
  if (!s.customer_email) throw new Error("no customer email on this order");
  if (!["replacement", "credit"].includes(type)) throw new Error("type must be replacement or credit");
  const mailbox = mailboxForBrand(s.store); if (!mailbox) throw new Error(`no mailbox for ${s.store}`);
  const opts = await stuckOptions(id, kind);
  let creditNote = null;
  if (type === "credit" && issue_now) {
    const st = storeByBrand(s.store); const cust = await findCustomer(st, opts.order.email || s.customer_email);
    if (!cust) throw new Error(`No Shopify customer for ${opts.order.email || s.customer_email} in ${s.store} — can't add credit. Send it as an offer instead.`);
    const r = await issueStoreCredit(st, cust.id, opts.credit.total.toFixed(2), opts.order.currency || "USD");
    creditNote = r.note;
    const aid = "act_" + crypto.randomUUID();
    await recordAction(aid, { kind: "shopify_propose_store_credit", title: `Store credit — ${s.store} (stuck package ${s.order_name})`, summary: `💳 ${usd(opts.credit.total)} = order ${usd(opts.credit.base)} + ${CREDIT_BONUS_PCT}% bonus`, ticketId: null, input: { email: opts.order.email || s.customer_email, amount: opts.credit.total, order: s.order_name, brand: s.store, reason: `stuck package ${kind}` } });
    await markAction(aid, "applied", { by: who, result: creditNote });
  }
  const subject = `An update on your ${s.store} order ${s.order_name}`;
  const r = await core.sendNewEmail({ mailbox, to: s.customer_email, subject, text, who, tags: ["stuck-package", type === "credit" ? "stuck-credit-offer" : "stuck-replacement-offer"], name: s.customer_name });
  if (creditNote) { try { await db(`UPDATE emily_actions SET ticket_id=$2 WHERE title LIKE $1 AND ticket_id IS NULL`, [`Store credit — ${s.store} (stuck package ${s.order_name})`, String(r.ticket_id)]); await core.addNote({ ticketId: String(r.ticket_id), text: `💳 ${creditNote} (${usd(opts.credit.base)} order + ${CREDIT_BONUS_PCT}% bonus) — by ${who}`, who }); } catch (_) {} }
  const note = type === "credit" ? `${issue_now ? "issued" : "offered"} store credit ${usd(opts.credit.total)} (incl. ${CREDIT_BONUS_PCT}% bonus)` : `offered replacement (${opts.items.filter((i) => i.in_stock).length}/${opts.items.length} lines in stock)`;
  await db(`UPDATE hd_stuck SET state='contacted', state_by=$2, state_at=now(), ticket_id=$3, note=COALESCE(note,'') || ' · ' || $4 WHERE id=$1`, [id, who, r.ticket_id, note]);
  if (creditNote) await core.audit({ ticketId: r.ticket_id, kind: "store-credit", detail: `${creditNote} (order ${s.order_number})`, who, target: s.order_number });
  return { ok: true, ticket_id: r.ticket_id, note, credit_note: creditNote };
}

function stuckEmailTemplate(s) {
  const first = String(s.customer_name || "").split(" ")[0] || "there";
  if (s.kind === "undelivered" && !s.also_never_scanned) {
    return `Hi ${first},\n\nWe wanted to check in about your order ${s.order_name}. It left us a while ago, but ${s.carrier || "the carrier"}'s tracking still doesn't show it delivered, and that's longer than it should take.\n\nWe've opened a trace with the carrier. If it hasn't arrived by the end of this week, just reply here and we'll make it right — we can send a replacement or refund the order, whichever you prefer.\n\nTracking: ${s.tracking}${s.tracking_url ? ` (${s.tracking_url})` : ""}\n\nSorry for the wait, and thank you for your patience.\n\n— The ${s.store} Team`;
  }
  return `Hi ${first},\n\nWe wanted to reach out about your order ${s.order_name}. A shipping label was created and the package was handed to ${s.carrier || "the carrier"}, but their tracking still hasn't shown it moving, which usually means it's sitting somewhere in their network rather than lost.\n\nWe've flagged it with the carrier on our end. If tracking doesn't update in the next couple of days, just reply here and we'll make it right — we can send a replacement or refund the order, whichever you prefer.\n\nTracking: ${s.tracking}${s.tracking_url ? ` (${s.tracking_url})` : ""}\n\nSorry for the wait, and thank you for your patience.\n\n— The ${s.store} Team`;
}

/* ---- Order edit: swap items on the customer's EXISTING order (Shopify order editing) instead of creating a
 * replacement order. Remove the out-of-stock line, add the chosen item, discount the new line so the customer
 * owes nothing extra; if the new item is cheaper, refund the difference. ShipStation picks up the edited order
 * as long as it hasn't shipped. Fulfilled lines can't be removed (Shopify forbids it) — that's reported. ---- */
async function editOrder(o, { remove = [], add = [], reason, who, refundDifference = true }) {
  const st = storeByBrand(o.store);
  const cur = o.currency || "USD";
  const b = await storeGraphQL(st, `mutation($id:ID!){ orderEditBegin(id:$id){ calculatedOrder{ id lineItems(first:50){ edges{ node{ id quantity editableQuantity sku title variant{ id } originalUnitPriceSet{ shopMoney{ amount } } } } } } userErrors{ field message } } }`, { id: o.id });
  const ue0 = b.orderEditBegin.userErrors; if (ue0 && ue0.length) throw new Error("begin: " + ue0.map((x) => x.message).join("; "));
  const calc = b.orderEditBegin.calculatedOrder; const cid = calc.id;
  const clines = (calc.lineItems.edges || []).map((e) => e.node);
  const parts = []; let removedValue = 0, addedValue = 0;
  for (const r of remove) {
    const li = clines.find((x) => (r.sku && String(x.sku || "").toLowerCase() === String(r.sku).toLowerCase()) || (r.title && String(x.title).toLowerCase() === String(r.title).toLowerCase()));
    if (!li) throw new Error(`"${r.sku || r.title}" isn't on order ${o.name}`);
    const qty = Math.min(Number(r.quantity) || li.quantity, li.quantity);
    if (li.editableQuantity < qty) throw new Error(`${li.title}: only ${li.editableQuantity} of ${li.quantity} can be removed — the rest has already shipped`);
    const d = await storeGraphQL(st, `mutation($id:ID!,$li:ID!,$q:Int!){ orderEditSetQuantity(id:$id, lineItemId:$li, quantity:$q, restock:true){ userErrors{ field message } } }`, { id: cid, li: li.id, q: li.quantity - qty });
    const ue = d.orderEditSetQuantity.userErrors; if (ue && ue.length) throw new Error(`remove ${li.title}: ` + ue.map((x) => x.message).join("; "));
    removedValue += Number(li.originalUnitPriceSet.shopMoney.amount) * qty; parts.push(`removed ${qty}× ${li.title}`);
  }
  for (const a of add) {
    let vid = a.variant_id || null, price = null, title = a.title || a.sku;
    if (!vid && a.sku) { const d = await storeGraphQL(st, `query($q:String!){ productVariants(first:1,query:$q){ edges{ node{ id title price sku availableForSale inventoryQuantity product{ title } } } } }`, { q: `sku:${a.sku}` }); const n = d.productVariants.edges[0] && d.productVariants.edges[0].node; if (!n) throw new Error(`no variant with SKU ${a.sku}`); if (!n.availableForSale) throw new Error(`${n.product.title} (${n.title}) is not available for sale`); vid = n.id; price = Number(n.price); title = `${n.product.title} (${n.title})`; }
    const qty = Number(a.quantity) || 1;
    const d = await storeGraphQL(st, `mutation($id:ID!,$v:ID!,$q:Int!){ orderEditAddVariant(id:$id, variantId:$v, quantity:$q, allowDuplicates:true){ calculatedLineItem{ id originalUnitPriceSet{ shopMoney{ amount } } } userErrors{ field message } } }`, { id: cid, v: vid, q: qty });
    const ue = d.orderEditAddVariant.userErrors; if (ue && ue.length) throw new Error(`add ${title}: ` + ue.map((x) => x.message).join("; "));
    const cl = d.orderEditAddVariant.calculatedLineItem; const unit = price != null ? price : Number(cl.originalUnitPriceSet.shopMoney.amount);
    addedValue += unit * qty; parts.push(`added ${qty}× ${title} ($${(unit * qty).toFixed(2)})`);
    a._cl = cl.id; a._line = unit * qty;
  }
  let net = Math.round((addedValue - removedValue) * 100) / 100;
  if (net > 0 && add.length) {
    let toDiscount = net;
    for (const a of add) { if (toDiscount <= 0) break; const amt = Math.min(toDiscount, a._line); const d = await storeGraphQL(st, `mutation($id:ID!,$li:ID!,$disc:OrderEditAppliedDiscountInput!){ orderEditAddLineItemDiscount(id:$id, lineItemId:$li, discount:$disc){ userErrors{ field message } } }`, { id: cid, li: a._cl, disc: { fixedValue: { amount: amt.toFixed(2), currencyCode: cur }, description: String(reason ? `Replacement — ${reason}` : "Replacement (no charge)").slice(0, 250) } }); const ue = d.orderEditAddLineItemDiscount.userErrors; if (ue && ue.length) throw new Error("discount: " + ue.map((x) => x.message).join("; ")); toDiscount -= amt; }
    parts.push(`$${net.toFixed(2)} discounted so nothing extra is charged`); net = 0;
  }
  const c = await storeGraphQL(st, `mutation($id:ID!,$note:String){ orderEditCommit(id:$id, notifyCustomer:false, staffNote:$note){ order{ id } userErrors{ field message } } }`, { id: cid, note: `${reason || "Item swap"} — by ${who || "Buzzin"}`.slice(0, 1000) });
  const ue = c.orderEditCommit.userErrors; if (ue && ue.length) throw new Error("commit: " + ue.map((x) => x.message).join("; "));
  let refundNote = null;
  if (net < 0 && refundDifference) {
    const owed = Math.abs(net);
    try { const fresh = await orderDetail(o.name); await refundOrder(fresh, { mode: "amount", amount: owed, note: `Difference after swap — ${reason || ""}`, notify: false }); refundNote = `$${owed.toFixed(2)} difference refunded to the original payment`; }
    catch (e) { refundNote = `$${owed.toFixed(2)} difference could NOT be refunded automatically (${e.message}) — refund it from the order page`; }
  }
  return { note: `Order ${o.name} edited: ${parts.join(" · ")}${refundNote ? " · " + refundNote : net < 0 ? ` · customer is owed $${Math.abs(net).toFixed(2)}` : ""}. ShipStation will pick up the change.`, net };
}
async function shopifyProposeOrderEdit(input) {
  if (!input.order) return { error: "Provide the order number." };
  const o = await orderDetail(input.order);
  if (o.error || o.note) return o;
  if (o.cancelled_at) return { note: `Order ${o.name} is cancelled — nothing to edit.` };
  const remove = Array.isArray(input.remove) ? input.remove : [], add = Array.isArray(input.add) ? input.add : [];
  if (!remove.length && !add.length) return { error: "Say what to remove and/or add (sku + quantity)." };
  for (const r of remove) { const li = o.items.find((x) => (r.sku && String(x.sku || "").toLowerCase() === String(r.sku).toLowerCase()) || (r.title && x.title.toLowerCase() === String(r.title).toLowerCase())); if (!li) return { error: `"${r.sku || r.title}" isn't on order ${o.name} — use the exact sku from shopify_lookup_order.` }; }
  const adds = [];
  for (const a of add) { if (!a.sku && !a.variant_id) return { error: "Each item to add needs a sku." }; try { const chk = await shopifyCheckStock(a.sku, o.store); const v = Array.isArray(chk) ? chk.flatMap((p) => (p.variants || []).map((x) => ({ ...x, product: p.product || p.title }))).find((x) => x.sku === a.sku) : null; if (v && !v.in_stock) return { note: `${v.product} (${v.size}) — SKU ${a.sku} — is OUT of stock; pick another item.` }; adds.push(`${a.quantity || 1}× ${v ? `${v.product || a.sku} (${v.size})` : a.sku}`); } catch (_) { adds.push(`${a.quantity || 1}× ${a.sku}`); } }
  const summary = `✏️ Edit order ${o.name} (${o.store}):${remove.length ? `\nRemove: ${remove.map((r) => `${r.quantity || "all"}× ${r.sku || r.title}`).join(", ")}` : ""}${add.length ? `\nAdd: ${adds.join(", ")}` : ""}\nThe customer is not charged anything extra; if the new item is cheaper the difference is refunded.${input.reason ? `\nReason: ${input.reason}` : ""}`;
  await stageAction({ kind: "shopify_propose_order_edit", input, title: `Order edit — ${o.name} (${o.store})`, summary, ticketId: input.ticket_id,
    exec: async () => await editOrder(o, { remove, add, reason: input.reason, who: "Emily", refundDifference: input.refund_difference !== false }) });
  return { ok: true, staged: true, note: `Staged an edit of ${o.name} for Jose's approval (remove ${remove.map((r) => r.sku || r.title).join(", ") || "nothing"}; add ${adds.join(", ") || "nothing"}). Nothing changes until he applies it. Tell the customer we're updating their order — do NOT say it's done.` };
}

/* ---- Order status next to every ticket (like Shopify's order list): a small cache refreshed in the background.
 * Orders referenced by tickets touched in the last 60 days, refreshed when older than 3 hours, 20 per pass. ---- */
async function refreshOrderCache() {
  if (!STORES.length) return;
  const { rows } = await db(`SELECT DISTINCT t.order_number FROM hd_tickets t LEFT JOIN hd_order_cache oc ON oc.order_name = t.order_number
                              WHERE t.order_number IS NOT NULL AND t.updated_at > now() - interval '60 days'
                                AND (oc.order_name IS NULL OR oc.checked_at < now() - interval '3 hours' OR (oc.admin_url IS NULL AND oc.error IS NULL))
                              ORDER BY 1 DESC LIMIT 20`);
  for (const r of rows) {
    try {
      const o = await orderDetail(r.order_number);
      if (o && o.id) {
        await db(`INSERT INTO hd_order_cache (order_name, store, financial, fulfillment, cancelled, edited, refunded, total, shipstation, tracking, admin_url, error, checked_at)
                  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NULL,now())
                  ON CONFLICT (order_name) DO UPDATE SET store=EXCLUDED.store, financial=EXCLUDED.financial, fulfillment=EXCLUDED.fulfillment, cancelled=EXCLUDED.cancelled, edited=EXCLUDED.edited, refunded=EXCLUDED.refunded, total=EXCLUDED.total, shipstation=EXCLUDED.shipstation, tracking=EXCLUDED.tracking, admin_url=EXCLUDED.admin_url, error=NULL, checked_at=now()`,
          [r.order_number, o.store, o.financial_status, o.fulfillment_status, !!o.cancelled_at, !!o.edited, Number(o.refunded || 0), Number(o.total || 0), o.shipstation ? (o.shipstation.shipstation_status || (o.shipstation.shipped ? "shipped" : null)) : null, (o.fulfillments || []).flatMap((f) => f.tracking || []).map((t) => t.number)[0] || null, o.admin_url || null]);
      } else {
        await db(`INSERT INTO hd_order_cache (order_name, error, checked_at) VALUES ($1,$2,now()) ON CONFLICT (order_name) DO UPDATE SET error=EXCLUDED.error, checked_at=now()`, [r.order_number, String((o && (o.error || (!o.id && o.note))) || "not found").slice(0, 200)]);
      }
    } catch (e) { await db(`INSERT INTO hd_order_cache (order_name, error, checked_at) VALUES ($1,$2,now()) ON CONFLICT (order_name) DO UPDATE SET error=EXCLUDED.error, checked_at=now()`, [r.order_number, e.message.slice(0, 200)]).catch(() => {}); }
  }
}

/* ---- Compose a new outbound email (Buzzin "New ticket" → Draft with Emily). The agent types rough notes;
 * Emily looks up the order/customer if given and writes the professional version in the brand's voice. ---- */
async function composeEmail({ brand, mailbox, to, name, order, subject, notes, who }) {
  if (!anthropic) throw new Error("ANTHROPIC_API_KEY not set");
  const rulesText = await core.policyText("rules", DEFAULT_RULES);
  const ctx = [];
  if (order) { try { const o = await orderDetail(order); if (o && o.id) ctx.push(`ORDER ${o.name} (${o.store}): placed ${o.created_at}, ${o.financial_status}/${o.fulfillment_status}${o.cancelled_at ? ", CANCELLED" : ""}${o.edited ? ", edited" : ""}; total $${o.total}; items: ${(o.items || []).map((i) => `${i.current_quantity != null ? i.current_quantity : i.quantity}× ${i.title}${i.variant ? " – " + i.variant : ""}`).join("; ")}${o.shipstation ? `; ShipStation: ${o.shipstation.shipstation_status || (o.shipstation.shipped ? "shipped" : "not shipped")}` : ""}`); else ctx.push(`ORDER ${order}: not found in Shopify.`); } catch (e) { ctx.push(`ORDER ${order}: lookup failed (${e.message})`); } }
  if (to) { try { const h = await customerHistory(to); if (h && (h.note || h.shopify)) ctx.push(`CUSTOMER HISTORY: ${h.note || ""}${h.shopify ? ` · ${h.shopify.lifetime_orders} lifetime orders, $${h.shopify.lifetime_spent} spent` : ""}`.slice(0, 1200)); } catch (_) {} }
  const prompt =
    `A ${brand} support agent${who ? ` (${who})` : ""} is starting a NEW email conversation with a customer — there is no incoming message to answer. ` +
    `Turn the agent's rough notes into the finished email the customer will receive.

` +
    `FROM: ${brand} <${mailbox}>
TO: ${to}${name ? ` (${name})` : ""}
${subject ? `SUBJECT THE AGENT SUGGESTED: ${subject}
` : ""}${order ? `ORDER MENTIONED: ${order}
` : ""}
` +
    `AGENT'S NOTES (what they want to tell the customer):
${notes}

` +
    (ctx.length ? `LIVE CONTEXT:
${ctx.join("\n")}

` : "") +
    `BRAND RULES:
${rulesText}

` +
    `Write it warm, clear and professional, in ${brand}'s voice, addressed to the customer by first name if known. Keep everything the agent asked for, don't add promises the notes don't make, no discounts or prices unless the notes give them, and sign off as Emily, ${brand}. ` +
    `Reply with ONLY a JSON object: {"subject": "...", "body": "..."} — body is plain text with blank lines between paragraphs.`;
  const out = await agentLoop([{ role: "user", content: prompt }], 5);
  let j = null; try { const m = String(out).match(/\{[\s\S]*\}/); j = m ? JSON.parse(m[0]) : null; } catch (_) { j = null; }
  if (!j || !j.body) j = { subject: subject || `A note from ${brand}`, body: String(out).replace(/^```(?:json)?|```$/g, "").trim() };
  if (!j.subject) j.subject = subject || `A note from ${brand}`;
  await core.audit({ kind: "emily-compose", detail: `Drafted a new email to ${to}${order ? ` about ${order}` : ""}`, who: who || "Emily", target: to }).catch(() => {});
  return j;
}

/* ---- Direct order actions from Buzzin app (a person is doing it, so no Slack approval) ---- */
async function applyOrderAction({ kind, order, input = {}, who = "Buzzin", ticketId = null }) {
  const o = await orderDetail(order);
  if (o.error) throw new Error(o.error);
  if (o.note) throw new Error(o.note);
  let result, title, summary;
  if (kind === "update_address") {
    const a = input.address || {};
    if (!(a.street1 && a.city && a.state && a.postal_code)) throw new Error("Street, city, state and ZIP are required.");
    if (!o.can_change_address) throw new Error(`${o.name} has already shipped or been cancelled — the address can't be changed.`);
    const addr = { name: a.name, street1: a.street1, street2: a.street2, city: a.city, state: String(a.state).toUpperCase(), postal_code: a.postal_code, country: String(a.country || "US").toUpperCase(), phone: a.phone };
    title = `Address change — order ${o.name}`; summary = [a.name, a.street1, a.street2, `${a.city}, ${a.state} ${a.postal_code}`, a.country].filter(Boolean).join(" · ");
    result = await applyAddressChange({ order: o.name }, addr, { st: storeByBrand(o.store), gid: o.id, name: o.name });
  } else if (kind === "cancel") {
    if (!o.can_cancel) throw new Error(`${o.name} can't be cancelled — it is ${o.cancelled_at ? "already cancelled" : "already fulfilled/shipped"}.`);
    title = `Cancel order ${o.name}`; summary = `${input.refund === false ? "no refund" : "full refund"} · ${input.restock === false ? "no restock" : "restock"} · reason ${input.reason_code || "CUSTOMER"}${input.note ? ` · ${input.note}` : ""}`;
    result = await cancelOrder(o, { reason: input.reason_code, refund: input.refund !== false, restock: input.restock !== false, notify: !!input.notify, note: input.note || `Cancelled from Buzzin by ${who}${ticketId ? ` (ticket ${ticketId})` : ""}` });
  } else if (kind === "refund") {
    if (!o.can_refund) throw new Error(`${o.name} has nothing left to refund.`);
    title = `Refund — order ${o.name}`; summary = input.mode === "amount" ? `$${Number(input.amount).toFixed(2)}` : input.mode === "items" ? `${(input.items || []).length} item line(s)${input.shipping ? " + shipping" : ""}` : "full refund";
    result = await refundOrder(o, { mode: input.mode || "full", items: input.items, amount: input.amount, shipping: !!input.shipping, note: input.note || `Refund from Buzzin by ${who}${ticketId ? ` (ticket ${ticketId})` : ""}`, notify: !!input.notify, restock: input.restock !== false });
  } else if (kind === "replacement") {
    const p = await prepareReplacement({ order: o.name, items: input.items, address: input.address, reason: input.reason });
    if (p.error) throw new Error(p.error); if (p.note) throw new Error(p.note);
    title = `Replacement order — from ${o.name}`; summary = `${p.itemsSummary} → ${p.shipTo}`;
    result = await createReplacementOrder(p.st, { email: p.email, shippingAddress: p.shippingAddress, lineItems: p.lineItems, origOrder: o.name, reason: input.reason });
  } else throw new Error(`Unknown order action "${kind}".`);
  const id = "act_" + crypto.randomUUID();
  await recordAction(id, { kind: `buzzin_${kind}`, title, summary, ticketId, input: { order: o.name, ...input } });
  await markAction(id, "applied", { by: who, result: result && result.note });
  if (ticketId) { try { await core.addNote({ ticketId: String(ticketId), text: `⚙️ ${title} — by ${who}\n${summary}\n→ ${result && result.note ? result.note : "done"}`, who }); } catch (e) { console.error("order action note:", e.message); } }
  try { core.slackPost(`⚙️ *${title}* · by ${who}${ticketId ? ` · ticket ${ticketId}` : ""}\n${summary}\n→ ${result && result.note ? result.note : "done"}`); } catch (_) {}
  const after = await orderDetail(o.name);
  try { await db(`UPDATE hd_order_cache SET checked_at = now() - interval '1 day' WHERE order_name=$1`, [o.name]); } catch (_) {}
  return { ok: true, title, note: result && result.note, order: after };
}
async function createDiscount(st, { kind, value, code, title, minSubtotal }) {
  const startsAt = new Date().toISOString();
  if (kind === "free_shipping") {
    const fs = { title: title || code, code, startsAt, customerSelection: { all: true }, destination: { all: true }, appliesOncePerCustomer: true, usageLimit: 1 };
    if (minSubtotal) fs.minimumRequirement = { subtotal: { greaterThanOrEqualToSubtotal: String(minSubtotal) } };
    const r = await storeGraphQL(st, `mutation($fs:DiscountCodeFreeShippingInput!){discountCodeFreeShippingCreate(freeShippingCodeDiscount:$fs){codeDiscountNode{id} userErrors{field message}}}`, { fs });
    const ue = r.discountCodeFreeShippingCreate.userErrors; if (ue && ue.length) throw new Error(ue.map((x) => x.message).join("; "));
    return { note: `Created single-use FREE SHIPPING code ${code} in ${st.brand}. Give it to the customer.` };
  }
  const cg = kind === "percentage"
    ? { value: { percentage: (Number(value) || 0) / 100 }, items: { all: true } }
    : { value: { discountAmount: { amount: String(value), appliesOnEachItem: false } }, items: { all: true } };
  const basic = { title: title || code, code, startsAt, customerSelection: { all: true }, customerGets: cg, appliesOncePerCustomer: true, usageLimit: 1 };
  const r = await storeGraphQL(st, `mutation($b:DiscountCodeBasicInput!){discountCodeBasicCreate(basicCodeDiscount:$b){codeDiscountNode{id} userErrors{field message}}}`, { b: basic });
  const ue = r.discountCodeBasicCreate.userErrors; if (ue && ue.length) throw new Error(ue.map((x) => x.message).join("; "));
  return { note: `Created single-use ${kind === "percentage" ? value + "% off" : "$" + value + " off"} code ${code} in ${st.brand}. Give it to the customer.` };
}
// Tickets whose current draft carries Jose's own redraft notes: he can make a one-time exception to a policy
// (e.g. a courtesy code on an Outlet order). The action is still staged for his approval.
const ownerOverride = new Set();
async function shopifyProposeDiscount(input) {
  const st = storeFromOrderOrBrand(input.order, input.brand);
  if (!st) return { error: "Couldn't determine the store — pass the order number or a brand (Larkspur Baby / Outlet / Bumbunny)." };
  if (/outlet/i.test(st.brand || "") && !ownerOverride.has(String(input.ticket_id || ""))) return { error: "Larkspur Baby Outlet takes and offers no discounts of any kind — don't offer a code for an Outlet order. Offer what the policy allows instead (e.g. store credit where it applies). Only Jose can make an exception, by asking for it in his redraft notes." };
  const kind = String(input.kind || "").toLowerCase();
  if (!["percentage", "fixed", "free_shipping"].includes(kind)) return { error: "kind must be percentage, fixed, or free_shipping." };
  if ((kind === "percentage" || kind === "fixed") && !(Number(input.value) > 0)) return { error: "Provide a positive value for a percentage/fixed discount." };
  const code = String(input.code || `EMILY${(Date.now() % 1e7).toString(36)}${crypto.randomBytes(2).toString("hex").slice(0, 3)}`).toUpperCase().replace(/[^A-Z0-9]/g, "");
  const label = kind === "free_shipping" ? "free shipping" : kind === "percentage" ? `${input.value}% off` : `$${input.value} off`;
  const orderRef = input.order ? String(input.order).trim().replace(/^#?/, "#") : "";
  // Record which order the courtesy is for, in the discount's admin title (traceability).
  const discTitle = input.title || `${label}${orderRef ? ` — order ${orderRef}` : ""} · ${code}`;
  await stageAction({ kind: "shopify_propose_discount", input, title: `Discount — ${st.brand}${orderRef ? ` (order ${orderRef})` : ""}`, ticketId: input.ticket_id,
    summary: `🏷️ Create a single-use ${label} code ${code}${orderRef ? ` for order ${orderRef}` : ""}${input.min_subtotal ? ` (min subtotal $${input.min_subtotal})` : ""} for the customer.`,
    exec: async () => await createDiscount(st, { kind, value: input.value, code, title: discTitle, minSubtotal: input.min_subtotal }) });
  return { ok: true, staged: true, note: `Staged a single-use ${label} code (${code}) for Jose's approval. It will NOT be created until he clicks Apply. You may tell the customer a code is on the way; don't promise it's active yet.` };
}

/* ---- NATIVE Shopify store credit (real account balance, no code) ---- */
async function findCustomer(st, email) {
  if (!email) return null;
  const d = await storeGraphQL(st, `query($q:String!){customers(first:1,query:$q){edges{node{id firstName displayName defaultEmailAddress{emailAddress}}}}}`, { q: `email:${email}` });
  const e = d.customers && d.customers.edges && d.customers.edges[0];
  return e ? e.node : null;
}
async function issueStoreCredit(st, customerGid, amount, currency) {
  // NOTE: we deliberately do NOT query back `account { balance }` — reading it needs the extra
  // read_store_credit_accounts scope. The write scope alone is enough to add the credit.
  const m = await storeGraphQL(st,
    `mutation($id:ID!,$in:StoreCreditAccountCreditInput!){storeCreditAccountCredit(id:$id,creditInput:$in){storeCreditAccountTransaction{id amount{amount currencyCode}} userErrors{field message}}}`,
    { id: customerGid, in: { creditAmount: { amount: String(amount), currencyCode: currency || "USD" } } });
  const ue = m.storeCreditAccountCredit.userErrors; if (ue && ue.length) throw new Error(ue.map((x) => x.message).join("; "));
  const tx = m.storeCreditAccountCredit.storeCreditAccountTransaction;
  const credited = tx && tx.amount ? `${tx.amount.amount} ${tx.amount.currencyCode}` : `${amount} ${currency || "USD"}`;
  return { ok: true, note: `✅ Added ${credited} store credit to the customer's account.` };
}
// DEBIT (remove) store credit — for correcting an over-credit. Same write scope; id accepts the customer ID.
async function debitStoreCredit(st, customerGid, amount, currency) {
  const m = await storeGraphQL(st,
    `mutation($id:ID!,$in:StoreCreditAccountDebitInput!){storeCreditAccountDebit(id:$id,debitInput:$in){storeCreditAccountTransaction{id amount{amount currencyCode}} userErrors{field message}}}`,
    { id: customerGid, in: { debitAmount: { amount: String(amount), currencyCode: currency || "USD" } } });
  const ue = m.storeCreditAccountDebit.userErrors; if (ue && ue.length) throw new Error(ue.map((x) => x.message).join("; "));
  const tx = m.storeCreditAccountDebit.storeCreditAccountTransaction;
  const debited = tx && tx.amount ? `${tx.amount.amount} ${tx.amount.currencyCode}` : `${amount} ${currency || "USD"}`;
  return { ok: true, note: `✅ Removed ${debited} from the customer's store credit.` };
}
// STAGE native store credit to the customer's account. On Apply it credits the account (Shopify auto-creates
// one if needed) — no code; it applies at checkout when the customer is signed in with that email.
async function shopifyProposeStoreCredit(input) {
  // Credit for specific items is worked out here from the order — what the customer paid for them INCLUDING
  // sales tax (same as a return or refund would give back), times percent (e.g. 50 for the one-time missing-items credit).
  let amount = Number(input.amount), calc = null;
  const isDebit0 = /^(debit|remove|deduct|reverse)$/i.test(String(input.action || "credit"));
  if (!isDebit0 && Array.isArray(input.items) && input.items.length && input.order) {
    const od = await orderDetail(String(input.order));
    if (!od || od.error || od.note) return { error: `Couldn't load order ${input.order} to price the items${od && (od.error || od.note) ? `: ${od.error || od.note}` : ""}.` };
    const pct = input.percent != null && input.percent !== "" ? Number(input.percent) : 100;
    if (!(pct > 0 && pct <= 100)) return { error: "percent must be between 1 and 100." };
    let sub = 0, tax = 0; const parts = [];
    for (const r of input.items) {
      const t = String(r.title || "").toLowerCase(), sku = String(r.sku || "").toLowerCase();
      const li = od.items.find((x) => (sku && String(x.sku || "").toLowerCase() === sku)) || od.items.find((x) => t && x.title.toLowerCase() === t) || od.items.find((x) => t && x.title.toLowerCase().includes(t));
      if (!li) return { error: `"${r.sku || r.title}" isn't on order ${od.name} — use the exact sku or title from the order.` };
      const q = Math.max(1, Math.floor(Number(r.quantity) || 1));
      sub += li.paid_each * q; tax += li.tax_each * q; parts.push(`${q}× ${li.title} ${usd(li.paid_each_incl_tax * q)}`);
    }
    const full = Math.round((sub + tax + 1e-9) * 100) / 100;
    amount = Math.round(full * pct + 1e-7) / 100;
    calc = `${parts.join(", ")} = ${usd(Math.round(sub * 100) / 100)} + ${usd(Math.round(tax * 100) / 100)} tax${pct !== 100 ? ` × ${pct}%` : ""}`;
  }
  if (!(amount > 0)) return { error: "Provide a positive dollar amount for the store credit (or the items + order so it can be calculated with tax)." };
  const st = storeFromOrderOrBrand(input.order, input.brand);
  if (!st) return { error: "Couldn't determine the store — pass the order number or a brand (Larkspur Baby / Outlet / Bumbunny)." };
  // find the customer: prefer explicit email, else the order's email
  let email = input.email || null, orderRef = "";
  if (!email && input.order) {
    try { const sf = await shopifyLookupOrder(String(input.order).trim()); const sn = Array.isArray(sf) ? sf[0] : null; if (sn) { email = sn.email; orderRef = sn.name; } } catch { /* ignore */ }
  }
  if (!email) return { error: "Couldn't find the customer email — pass email or a valid order number." };
  const cust = await findCustomer(st, email);
  if (!cust) return { note: `No Shopify customer found for ${email} in ${st.brand}. Native store credit needs a customer record — confirm the checkout email, or use a discount code instead.` };
  const amt = amount.toFixed(2);
  const isDebit = /^(debit|remove|deduct|reverse)$/i.test(String(input.action || "credit"));
  if (isDebit) {
    await stageAction({ kind: "shopify_propose_store_credit", input, title: `Store credit REMOVAL — ${st.brand}${orderRef ? ` (order ${orderRef})` : ""}`, ticketId: input.ticket_id,
      summary: `💳➖ REMOVE *$${amt}* store credit from ${cust.displayName || email} (${email})${orderRef ? ` · order ${orderRef}` : ""}. Correction/debit.${input.reason ? ` Reason: ${input.reason}` : ""}`,
      exec: async () => await debitStoreCredit(st, cust.id, amt, "USD") });
    return { ok: true, staged: true, note: `Staged a REMOVAL of $${amt} store credit from ${email} (${st.brand}) for Jose's approval. It will NOT be deducted until he clicks Apply. This is an internal correction — do NOT email the customer about it unless asked.` };
  }
  await stageAction({ kind: "shopify_propose_store_credit", input, title: `Store credit — ${st.brand}${orderRef ? ` (order ${orderRef})` : ""}`, ticketId: input.ticket_id,
    summary: `💳 Add *$${amt}* native store credit to ${cust.displayName || email} (${email})${orderRef ? ` · order ${orderRef}` : ""}${calc ? `\n🧮 ${calc}` : ""}. Applies at checkout when signed in — no code.`,
    exec: async () => await issueStoreCredit(st, cust.id, amt, "USD") });
  return { ok: true, staged: true, amount: Number(amt), breakdown: calc || undefined, note: `Staged $${amt} native store credit${calc ? ` (${calc})` : ""} for ${email} (${st.brand}) for Jose's approval. It will NOT be added until he clicks Apply. In your reply, tell the customer we're adding $${amt} in store credit to their account (this email) and it applies automatically at checkout when they're signed in — do NOT say it's a code, and don't say it's done yet.` };
}


// Everything we hold on one customer, from the console's own database (hd_* tables) plus Emily's
// action log. This is how "one-time" goodwill becomes enforceable: she can see it was already given.
async function customerHistory(email) {
  const e = String(email || "").trim().toLowerCase();
  if (!e) return { error: "email required" };
  if (!pool) return { note: "no database connected — history unavailable" };
  // Test customers (Returns → Settings → Claims): no history, so test runs never shape how Emily treats them.
  try { const R = require("./returns"); if (R.isTestEmail(e, await R.settings())) return { email: e, tickets: [], actions_applied: [], goodwill_credits_given: 0, replacements_given: 0, discounts_given: 0 }; } catch (_) {}
  const out = { email: e, tickets: [], actions_applied: [], goodwill_credits_given: 0, replacements_given: 0, discounts_given: 0 };
  try {
    const t = await db(`SELECT id, subject, brand, status, created_at, last_message_at, tags,
                               (SELECT left(m.body_text,300) FROM hd_messages m WHERE m.ticket_id=t.id AND m.from_agent ORDER BY m.at DESC LIMIT 1) AS our_last_reply
                          FROM hd_tickets t WHERE lower(customer_email)=$1 ORDER BY created_at DESC LIMIT 12`, [e]);
    out.tickets = t.rows.map((r) => ({ id: String(r.id), subject: r.subject, brand: r.brand, status: r.status, opened: r.created_at, last_activity: r.last_message_at, tags: r.tags || [], our_last_reply: r.our_last_reply || null }));
    const ids = t.rows.map((r) => String(r.id));
    const a = await db(`SELECT kind, title, summary, status, decided_at, input FROM emily_actions
                         WHERE status='applied' AND (ticket_id = ANY($1) OR lower(input->>'email')=$2) ORDER BY decided_at DESC LIMIT 30`, [ids, e]);
    out.actions_applied = a.rows.map((r) => ({ kind: r.kind, title: r.title, summary: (r.summary || "").slice(0, 200), when: r.decided_at }));
    for (const r of a.rows) {
      if (r.kind === "shopify_propose_store_credit" && !/removal/i.test(r.title || "")) {
        out.goodwill_credits_given += 1;
      }
      if (r.kind === "shopify_propose_replacement") out.replacements_given += 1;
      if (r.kind === "shopify_propose_discount") out.discounts_given += 1;
    }
    try { const cp = await customerProfile(e); out.shopify = { lifetime_orders: cp.lifetime.orders, lifetime_spent: cp.lifetime.spent, store_credit_balance: cp.lifetime.store_credit, customer_since: cp.lifetime.first_order, stores: cp.stores.filter((x) => x.found).map((x) => ({ store: x.store, orders: x.orders_count, spent: x.amount_spent, tags: x.tags, recent_orders: x.orders.slice(0, 5) })) }; } catch (_) {}
    out.note = out.tickets.length ? `${out.tickets.length} previous ticket(s); ${out.goodwill_credits_given} store credit(s), ${out.replacements_given} replacement(s), ${out.discounts_given} discount code(s) already given.` : "No previous tickets on record for this email.";
  } catch (err) { out.error = err.message; }
  return out;
}

/* ---- Customer profile (what Gorgias showed in its Shopify sidebar): profile per store, purchase summary, lifetime value, recent orders, store credit ---- */
const CUSTOMER_PROFILE_QUERY = `query($q:String!){customers(first:1,query:$q){edges{node{
  id firstName lastName displayName phone createdAt tags note numberOfOrders amountSpent{amount currencyCode}
  defaultEmailAddress{ emailAddress marketingState } defaultAddress{ address1 city provinceCode zip countryCodeV2 }
  orders(first:10,sortKey:CREATED_AT,reverse:true){edges{node{ id name createdAt cancelledAt displayFinancialStatus displayFulfillmentStatus totalPriceSet{shopMoney{amount currencyCode}} }}}
}}}}`;
// Store credit is asked for separately: it needs its own scope (read_store_credit_accounts) and must not take the whole profile down with it.
const CUSTOMER_CREDIT_QUERY = `query($id:ID!){ customer(id:$id){ storeCreditAccounts(first:3){edges{node{ balance{amount currencyCode} }}} } }`;
const CUSTOMER_BY_ID_QUERY = CUSTOMER_PROFILE_QUERY.replace("query($q:String!){customers(first:1,query:$q){edges{node{", "query($id:ID!){customer(id:$id){").replace(/\}\}\}\}`$/, "}}`");
const ORDER_CUSTOMER_QUERY = `query($q:String!){orders(first:1,query:$q){edges{node{ customer{ id } }}}}`;
async function customerProfile(email, orderHint) {
  const e = String(email || "").trim().toLowerCase();
  if (!e) return { error: "email required" };
  const stores = [];
  for (const st of STORES) {
    try {
      const d = await storeGraphQL(st, CUSTOMER_PROFILE_QUERY, { q: `email:${e}` });
      let n = d.customers && d.customers.edges && d.customers.edges[0] && d.customers.edges[0].node;
      if (!n) {
        // Email search missed (different checkout email, guest account) — go through a known order instead.
        const hint = String(orderHint || "").replace(/^#/, "").toUpperCase();
        const q = hint ? `name:${hint}` : `email:${e}`;
        try {
          const o = await storeGraphQL(st, ORDER_CUSTOMER_QUERY, { q });
          const cid = o.orders && o.orders.edges && o.orders.edges[0] && o.orders.edges[0].node.customer && o.orders.edges[0].node.customer.id;
          if (cid) { const c = await storeGraphQL(st, CUSTOMER_BY_ID_QUERY, { id: cid }); n = c.customer || null; }
        } catch (err) { console.error(`customer via order ${st.brand} ${q}: ${err.message}`); }
      }
      if (!n) { stores.push({ store: st.brand, found: false }); continue; }
      let credit = 0, creditError = null;
      try { const c = await storeGraphQL(st, CUSTOMER_CREDIT_QUERY, { id: n.id }); credit = (((c.customer || {}).storeCreditAccounts || {}).edges || []).reduce((a, x) => a + Number(x.node.balance.amount || 0), 0); }
      catch (err) { creditError = err.message; }
      stores.push({
        store: st.brand, found: true, id: n.id, admin_url: `https://admin.shopify.com/store/${String(st.domain).replace(/\.myshopify\.com$/i, "")}/customers/${String(n.id).split("/").pop()}`,
        name: n.displayName || [n.firstName, n.lastName].filter(Boolean).join(" "), phone: n.phone, created_at: n.createdAt, tags: n.tags || [], note: n.note,
        marketing: n.defaultEmailAddress && n.defaultEmailAddress.marketingState, address: n.defaultAddress,
        orders_count: Number(n.numberOfOrders || 0), amount_spent: Number((n.amountSpent || {}).amount || 0), currency: (n.amountSpent || {}).currencyCode || "USD", store_credit: credit, credit_error: creditError,
        orders: (n.orders.edges || []).map((x) => ({ name: x.node.name, admin_url: adminOrderUrl(st, x.node.id), at: x.node.createdAt, cancelled: !!x.node.cancelledAt, financial: x.node.displayFinancialStatus, fulfillment: x.node.displayFulfillmentStatus, total: Number(x.node.totalPriceSet.shopMoney.amount) })),
      });
    } catch (err) { console.error(`customer profile ${st.brand} ${e}: ${err.message}`); stores.push({ store: st.brand, found: false, error: err.message }); }
  }
  const found = stores.filter((x) => x.found);
  const tickets = pool ? (await db(`SELECT id, subject, brand, status, created_at, last_message_at, messages_count FROM hd_tickets WHERE lower(customer_email)=$1 ORDER BY last_message_at DESC NULLS LAST LIMIT 8`, [e])).rows : [];
  const tcount = pool ? (await db(`SELECT count(*)::int AS n FROM hd_tickets WHERE lower(customer_email)=$1`, [e])).rows[0].n : tickets.length;
  return {
    email: e, name: found.map((x) => x.name).find(Boolean) || null, phone: found.map((x) => x.phone).find(Boolean) || null,
    lifetime: { orders: found.reduce((a, x) => a + x.orders_count, 0), spent: found.reduce((a, x) => a + x.amount_spent, 0), store_credit: found.reduce((a, x) => a + x.store_credit, 0), currency: (found[0] && found[0].currency) || "USD", first_order: found.map((x) => x.created_at).filter(Boolean).sort()[0] || null },
    stores, tickets_count: tcount,
    tickets: tickets.map((t) => ({ id: String(t.id), subject: t.subject, brand: t.brand, status: t.status, opened: t.created_at, last: t.last_message_at, messages: t.messages_count })),
  };
}

/* ---- Returns: stage a return + prepaid label (returns.js does the work on Apply) ---- */
/* Returns already started (Buzzin's returns portal): look them up, and cancel one the customer no longer wants.
   Cancelling follows the same rule as the portal's own Cancel button — only while the label hasn't been scanned by the
   carrier — so Emily does it right away instead of waiting for approval. */
async function returnFind(input) {
  const order = String(input.order || "").trim().replace(/^#/, ""), email = String(input.email || "").trim().toLowerCase(), rma = String(input.rma || "").trim();
  if (!order && !email && !rma) return { error: "Pass the order number, the customer's email, or the RMA." };
  const bare = /^\d+$/.test(order) ? order : "~";   // a bare number matches either store; "LB…" only matches LB
  const rows = (await db(`SELECT * FROM hd_returns WHERE ($1<>'' AND upper(replace(order_name,'#','')) IN (upper($1), upper('LB'||$2), upper('LBO'||$2)))
      OR ($3<>'' AND lower(email)=$3) OR ($4<>'' AND upper(rma)=upper($4)) ORDER BY created_at DESC LIMIT 10`, [order, bare, email, rma])).rows;
  const R = require("./returns");
  return rows.map(R.rowToRec);
}
async function returnLookup(input) {
  const recs = await returnFind(input); if (recs.error) return recs;
  if (!recs.length) return { found: false, note: "No return has been started for this in Buzzin's returns portal." };
  return { found: true, returns: recs.map((r) => ({ rma: r.rma, order: r.order_name, status: r.status, started: r.created_at, refund_method: r.refund_method,
    items: (r.items || []).map((i) => `${i.quantity}× ${i.title}${i.variant ? ` (${i.variant})` : ""}${i.reason ? ` — ${i.reason}` : ""}`),
    tracking: r.tracking_number || null, carrier_status: r.tracking_text || r.tracking_code || null, refunded_amount: r.refunded_amount || null,
    can_cancel: r.status === "label_created" && !r.accepted_at && !require("./returns").isMoving(r.tracking_code, r.tracking_text) })) };
}
async function returnCancel(input) {
  const recs = await returnFind(input); if (recs.error) return recs;
  const open = recs.filter((r) => !["cancelled", "refunded"].includes(r.status));
  if (!open.length) return { ok: false, note: recs.length ? `Nothing to cancel — the return${recs.length > 1 ? "s are" : " is"} already ${[...new Set(recs.map((r) => r.status))].join(" / ")}.` : "No return has been started for this order in the returns portal." };
  const R = require("./returns"); const done = [], blocked = [];
  for (const r of open) {
    const ok = r.status === "label_created" && !r.accepted_at && !require("./returns").isMoving(r.tracking_code, r.tracking_text);
    if (!ok) { blocked.push(`${r.rma} is ${r.status === "label_created" ? "already scanned by the carrier" : r.status.replace(/_/g, " ")}`); continue; }
    const why = `Cancelled at the customer's request${input.ticket_id ? ` (ticket ${input.ticket_id})` : ""}${input.reason ? ` — ${String(input.reason).slice(0, 200)}` : ""}`;
    const after = await R.cancel(r, why, "Emily");
    done.push({ rma: r.rma, items: (r.items || []).map((i) => `${i.quantity}× ${i.title}`), label_voided: !!(after && after.label_voided) });
    core.slackPost(`↩️❌ Return ${r.rma} (${r.order_name}) cancelled by Emily at the customer's request${input.ticket_id ? ` · ticket ${input.ticket_id}` : ""}`).catch(() => {});
  }
  return { ok: done.length > 0, cancelled: done, could_not_cancel: blocked,
    note: done.length ? "Done — the return is cancelled and the prepaid label is void. Tell the customer it's cancelled and they don't need to send anything back (the old label won't work anymore)." : "Couldn't cancel: the package is already on its way back (or delivered). Tell the customer it's already in transit, so we'll process it when it arrives; escalate if they want something else." };
}
async function returnPropose(input) {
  const order = String(input.order || "").trim();
  const items = Array.isArray(input.items) ? input.items.filter((i) => i && (i.title || i.sku)) : [];
  if (!order || !items.length) return { error: "Pass the order number and the items to return." };
  const R = require("./returns");
  let prep;
  try { prep = await R.staffLookup(order); } catch (e) { return { error: e.message }; }
  // A return (with its prepaid label) may already exist for this order — never stage a second one.
  try {
    const name = String(prep.order.name || order).replace(/^#/, "");
    const ex = (await db(`SELECT * FROM hd_returns WHERE ltrim(order_name,'#')=$1 AND status <> 'cancelled' ORDER BY created_at`, [name])).rows.map(R.rowToRec);
    const covers = ex.filter((r) => (r.items || []).some((it) => items.some((i) => (i.sku && it.sku === i.sku) || (i.title && String(it.title || "").toLowerCase().includes(String(i.title).toLowerCase())))));
    if (covers.length) {
      const st = await R.settings().catch(() => ({}));
      const pending = await pendingFiles(input.ticket_id).catch(() => []);
      return { ok: false, already_returned: true,
        returns: covers.map((r) => ({ rma: r.rma, status: r.status, created_at: r.created_at, items: (r.items || []).map((i) => `${i.quantity || 1}× ${i.title}`), refund_method: r.refund_method,
          tracking_number: r.tracking_number, label_link: `${R.linkBase(r.store, st)}/returns/label/${r.id}/${R.labelToken(r.id)}` })),
        label_pdf_attaches_to_next_reply: pending.length > 0,
        note: `These items already have a return with a prepaid label — do NOT stage another return. In the reply, give the customer the label link(s) above (they open the printable label) and the tracking number, and say it's already set up. ${pending.length ? "The label PDF(s) will also be attached to this reply automatically." : ""} No approval needed for this (escalate=false).` };
    }
  } catch (e) { console.error("return check:", e.message); }
  const method = input.refund_method === "store_credit" ? "store_credit" : "original";
  const blocked = items.map((i) => prep.items.find((x) => (i.sku && x.sku === i.sku) || (i.title && x.title.toLowerCase().includes(String(i.title).toLowerCase())))).filter((x) => x && !x.eligible);
  const summary = `↩️ Return ${items.map((i) => `${i.quantity || 1}× ${i.title || i.sku}${i.reason ? ` (${i.reason})` : ""}`).join(", ")} on ${prep.order.name} · ${method === "store_credit" ? "store credit + bonus" : "refund to original payment"}. Buys a prepaid ShipStation label and attaches it to the reply.${blocked.length ? ` ⚠️ Outside policy: ${blocked.map((b) => `${b.title} — ${b.why}`).join("; ")} (applying overrides it).` : ""}`;
  await stageAction({ kind: "return_propose", input, title: `Return + label — ${prep.order.name}`, summary, ticketId: input.ticket_id,
    exec: async () => {
      const { rec, file } = await R.createForTicket({ orderName: order, lines: items, refundMethod: method, ticketId: input.ticket_id, who: "Emily (approved)", staffOverride: true });
      return { ok: true, note: `Return ${rec.rma} created · label ${rec.tracking_number}${rec.test_label ? " (TEST label)" : ""}${file ? " · label PDF attached to the reply" : ""}`, files: file ? [file] : [] };
    } });
  return { ok: true, staged: true, note: `Staged a return with a prepaid label on ${prep.order.name} for approval.${blocked.length ? " Some items are outside the return policy — mention it to Jose in your escalation." : ""} In your reply say the prepaid return label is attached, how to drop it off, and that the refund is issued once the package is delivered back to us.` };
}

/* ---------------- Tools (read + approval-gated writes; used by DM + draft loop) ---------------- */
const TOOLS = [
  { name: "shopify_lookup_order", description: "Look up a real Shopify order by order name (e.g. #LB189673, #LBO8425, #BB21953) or customer email. It reads the brand PREFIX (LBO/LB/BB, longest-first) to route to the right store and tries every name format (with/without # and the bare number), then falls back to all stores. Pass the order number EXACTLY as the customer wrote it, including the BB/LB/LBO letters. Each result includes which store it belongs to plus status, fulfillment, tracking, line items, shipping address.",
    input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
  { name: "product_info", description: "Search the store's product knowledge (every product's description, fabric, features, price / sale price, sizes in stock, rating, its SIZE CHART as text, and the store's pages like the fabric story). Use for product, sizing, fabric, care, gift or recommendation questions before answering. Pass the customer's question (and the product name if known) and the brand.",
    input_schema: { type: "object", properties: { query: { type: "string" }, brand: { type: "string", description: "Larkspur Baby or Larkspur Baby Outlet" }, product_url: { type: "string" } }, required: ["query"] } },
  { name: "shopify_check_stock", description: "Check LIVE stock for a PRODUCT and each of its sizes/variants. Use this WHENEVER a customer asks whether an item/print/size is available, asks what sizes you have, or BEFORE you offer or refuse a replacement in a specific print/size. Pass a product name or print (e.g. 'Puppy Love') or a SKU; optionally a brand hint ('Larkspur Baby' / 'Outlet' / 'Bumbunny'). Returns each size with in_stock (true/false) and quantity. NEVER decide replacement availability from an order's line items — always confirm here first.",
    input_schema: { type: "object", properties: { query: { type: "string" }, brand: { type: "string" } }, required: ["query"] } },
  { name: "buzzin_propose_profile_email_fix", description: "STAGE a fix to the email on a customer's Buzzin sign-up (marketing profile) for Jose's approval — use when shopify_check_subscription shows they signed up with a mistyped email (email_typo), or they ask to change the email they signed up with. Re-sends the welcome email (with their code) to the corrected address. Pass current_email (the one on the sign-up), email (the correct one), ticket_id. Handle it yourself — never leave it as a to-do.",
    input_schema: { type: "object", properties: { current_email: { type: "string" }, email: { type: "string" }, resend_welcome: { type: "boolean" }, ticket_id: { type: "string" } }, required: ["current_email", "email"] } },
  { name: "shopify_check_subscription", description: "Check whether a customer is ALREADY subscribed to email / newsletter marketing. Use this WHENEVER a customer asks to sign up for emails, to be added to the newsletter/mailing list, or whether they're on the list. Also use it when someone says they didn't get the welcome email or their discount code. Pass the customer's email and/or phone (optionally a brand hint). Returns Buzzin's sign-up record (email/text consent, when they signed up, the last marketing emails/texts sent with delivered/bounced, and their own still-usable discount codes) plus Shopify's marketing state. If subscribed, CONFIRM they're already on the list instead of telling them to sign up.",
    input_schema: { type: "object", properties: { email: { type: "string" }, phone: { type: "string" }, brand: { type: "string" } } } },
  { name: "shipstation_lookup", description: "LIVE shipping status from ShipStation (the fulfillment system) by order number or customer email: order status, on-hold, the ship-to address on file, carrier, service, tracking number, ship date, and whether the address can still be changed (only before it ships). Use for any 'where is my order / tracking / did it ship / can I change my address' question — it's the source of truth for fulfillment.",
    input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
  { name: "shopify_propose_email_change", description: "STAGE a change to the EMAIL on an order (Shopify + ShipStation) for Jose's one-click approval, so order and shipping emails go to the right inbox. Use whenever a customer asks to update/correct the email on an order (typo at checkout, old address). Pass the order number, the new email, and ticket_id. Handle it yourself — never leave it as a to-do for the team.",
    input_schema: { type: "object", properties: { order: { type: "string" }, email: { type: "string" }, ticket_id: { type: "number" } }, required: ["order", "email"] } },
  { name: "shipstation_propose_change", description: "STAGE a change to an order for Jose's one-click approval (does NOT execute until he clicks Apply in Slack). An address change is written to BOTH ShipStation AND Shopify (Shopify doesn't push address edits to ShipStation after an order is placed, so both are kept in sync; ShipStation is re-checked at Apply time). This WORKS EVEN IF the order hasn't synced to ShipStation yet — it corrects Shopify now and ShipStation imports the fix on sync (Apply also writes ShipStation directly the moment it has synced). Use it WHENEVER the customer asked to correct their shipping ADDRESS and gave the new address (or to HOLD/UNHOLD) and the order has NOT shipped/been fulfilled — do NOT decline just because shipstation_lookup didn't find it yet; that only means it hasn't synced. action='update_address' (needs street1, city, state, postal_code; use the 2-letter state code e.g. TX and 2-letter country e.g. US; name/street2/phone optional) | 'hold' (optional hold_until YYYY-MM-DD, needs the order in ShipStation) | 'unhold'. Never tell the customer it's done — say we're getting it updated. Pass ticket_id.",
    input_schema: { type: "object", properties: { order: { type: "string" }, action: { type: "string" }, name: { type: "string" }, street1: { type: "string" }, street2: { type: "string" }, city: { type: "string" }, state: { type: "string" }, postal_code: { type: "string" }, country: { type: "string" }, phone: { type: "string" }, hold_until: { type: "string" }, ticket_id: { type: "number" } }, required: ["order", "action"] } },
  { name: "shopify_propose_replacement", description: "LAST RESORT ONLY: stage a separate NO-CHARGE replacement order (new $0 order, free shipping) for Jose's approval. Use it ONLY when the original order has ALREADY SHIPPED and the package was lost/damaged (Package Protection) so an order edit is impossible. For anything on an order that hasn't shipped — out-of-stock swaps, wrong item, size change — use shopify_propose_order_edit instead; never create an additional order for those. Pass the original order number, items, and ticket_id. SHIP-TO: by default it ships to the shipping address on that order. If it must go anywhere else — the order went to a wrong/old address, or the customer gave or confirmed a different address — you MUST pass the correct one in address (with the recipient's full name). Never put an address only in reason: reason is a note and is never used for shipping. Check the 'Ship to' line in the result before telling the customer where it's going.",
    input_schema: { type: "object", properties: { order: { type: "string" }, items: { type: "array", items: { type: "object", properties: { sku: { type: "string" }, title: { type: "string" }, quantity: { type: "number" } } } },
      address: { type: "object", description: "Where the replacement ships when it is NOT the address on the original order. Recipient first and last name required.", properties: { name: { type: "string" }, street1: { type: "string" }, street2: { type: "string" }, city: { type: "string" }, state: { type: "string" }, postal_code: { type: "string" }, country: { type: "string" }, phone: { type: "string" } }, required: ["name", "street1", "city", "state", "postal_code"] },
      reason: { type: "string" }, email: { type: "string" }, ticket_id: { type: "number" } }, required: ["order"] } },
  { name: "shopify_propose_cancel", description: "STAGE a cancellation of an UNSHIPPED order for Jose's one-click approval (does NOT cancel until he clicks Apply). Use when the customer asks to cancel an order that has not been fulfilled/shipped (check shopify_lookup_order / shipstation_lookup first). By default the payment is refunded in full and stock is returned; pass refund=false only if the customer explicitly wants to keep a credit instead. If the order has already shipped, do NOT use this — explain it's on its way and lay out the return options. Pass the order number, a short reason, and ticket_id. Never tell the customer it's done — say we're taking care of it.",
    input_schema: { type: "object", properties: { order: { type: "string" }, reason: { type: "string" }, reason_code: { type: "string", description: "CUSTOMER (default) | INVENTORY | OTHER" }, refund: { type: "boolean" }, ticket_id: { type: "number" } }, required: ["order"] } },
  { name: "shopify_propose_refund", description: "STAGE a refund to the customer's ORIGINAL PAYMENT for Jose's one-click approval (does NOT refund until he clicks Apply). Three ways: no items and no amount = refund everything still refundable (items + shipping); items:[{sku or title, quantity}] = refund just those lines (add shipping=true to include shipping); amount = a specific dollar figure (partial/goodwill refund). Use for approved returns received, damaged/missing items the customer wants money back for, or an approved partial refund — NOT for store credit (use shopify_propose_store_credit) and NOT to cancel an unshipped order (use shopify_propose_cancel). CALL customer_history first. Pass the order number, a reason, and ticket_id. Tell the customer the refund is being processed and takes 5–10 business days to show — never say it has been issued.",
    input_schema: { type: "object", properties: { order: { type: "string" }, items: { type: "array", items: { type: "object", properties: { sku: { type: "string" }, title: { type: "string" }, quantity: { type: "number" } } } }, amount: { type: "number" }, shipping: { type: "boolean" }, restock: { type: "boolean" }, reason: { type: "string" }, ticket_id: { type: "number" } }, required: ["order"] } },
  { name: "shopify_propose_order_edit", description: "STAGE an EDIT of the customer's existing order for Jose's one-click approval (does NOT change anything until he applies it): remove line(s) and/or add line(s) on the SAME order. THIS is how a replacement is done — when a customer picks a replacement for an out-of-stock item, remove the out-of-stock line and add the item they chose; the added item is discounted so the customer pays nothing extra, and if it's cheaper the difference is refunded. Check stock with shopify_check_stock first and use exact SKUs from shopify_lookup_order. Only works while the lines haven't shipped. Do NOT create a replacement order for this. Pass order, remove:[{sku,quantity}], add:[{sku,quantity}], reason, ticket_id.",
    input_schema: { type: "object", properties: { order: { type: "string" }, remove: { type: "array", items: { type: "object", properties: { sku: { type: "string" }, title: { type: "string" }, quantity: { type: "number" } } } }, add: { type: "array", items: { type: "object", properties: { sku: { type: "string" }, quantity: { type: "number" } } } }, reason: { type: "string" }, refund_difference: { type: "boolean" }, ticket_id: { type: "number" } }, required: ["order"] } },
  { name: "shopify_check_discount", description: "Look up a discount code LIVE in Shopify before answering anything about a specific code (\"my code isn't working\", \"is X still valid\"). Returns whether it exists, the exact spelling (near-misses like HAPPYHOLIDAY → happyholidays come back as did_you_mean), status, start/end, what it applies to, minimum, whether it combines with other discounts, and a link that applies it at checkout. Larkspur Baby only — the Outlet has no discounts. Never share a code marked private, and never list codes the customer didn't ask about.",
    input_schema: { type: "object", properties: { code: { type: "string" }, brand: { type: "string" }, order: { type: "string" } }, required: ["code"] } },
  { name: "shopify_propose_discount", description: "STAGE a single-use discount CODE for the customer, for Jose's one-click approval (does NOT create until he clicks Apply). kind='percentage' (value=percent, e.g. 10) | 'fixed' (value=dollars off) | 'free_shipping' (optional min_subtotal). Route by passing the order number OR a brand (Larkspur Baby / Outlet / Bumbunny). Use for approved goodwill discounts or a free-shipping courtesy. Optionally pass a code; otherwise one is generated. Pass ticket_id. In your draft reply, write the code EXACTLY as {{DISCOUNT_CODE}} (e.g. 'use code {{DISCOUNT_CODE}} at checkout') — it is swapped for the real, active code the moment Jose approves; never invent a code and never say it is active yet.",
    input_schema: { type: "object", properties: { order: { type: "string" }, brand: { type: "string" }, kind: { type: "string" }, value: { type: "number" }, code: { type: "string" }, min_subtotal: { type: "number" }, title: { type: "string" }, ticket_id: { type: "number" } }, required: ["kind"] } },
  { name: "shopify_propose_store_credit", description: "STAGE a NATIVE Shopify store-credit change on the customer's account for Jose's one-click approval (does NOT execute until he clicks Apply). action='credit' (default) ADDS real store credit to the account balance — NOT a code; it applies automatically at checkout when the customer is signed in with that email (Shopify auto-creates the account if needed). Use credit for any approved STORE-CREDIT resolution (Package Protection lost/stolen credit, goodwill credit, non-PP 50% missing-items credit). action='debit' REMOVES store credit from the account — use ONLY to correct an over-credit / duplicate credit (e.g. the same credit was applied twice); a debit is an internal correction, so do NOT email the customer about it. For a credit that's for specific items (defective, damaged, missing, wrong item…) pass order + items (sku/title + quantity) and optional percent — DON'T type the amount: the tool prices the items at what the customer paid INCLUDING sales tax and tells you the exact amount to quote. Pass amount only for a credit not tied to items, or for a debit. Pass the order number (preferred — routes the store and finds the customer) or brand + email; optional reason; ticket_id. For a credit, word your reply as account credit, never a code.",
    input_schema: { type: "object", properties: { action: { type: "string", description: "'credit' (add, default) or 'debit' (remove, to fix an over-credit)" }, order: { type: "string" }, brand: { type: "string" }, email: { type: "string" }, amount: { type: "number", description: "Dollars. Only for credits NOT tied to specific items (e.g. a goodwill amount) or for a debit. For items, pass items instead — the amount is calculated with tax." }, items: { type: "array", description: "Items the credit is for (sku or title from the order + quantity). The tool prices them at what the customer paid INCLUDING sales tax.", items: { type: "object", properties: { sku: { type: "string" }, title: { type: "string" }, quantity: { type: "number" } } } }, percent: { type: "number", description: "Share of the items' value to credit (default 100; 50 for the one-time missing-items credit)." }, reason: { type: "string" }, ticket_id: { type: "number" } } } },
  { name: "return_lookup", description: "Look up returns the customer already started in our returns portal: RMA, status (label_created = label made but not shipped, in_transit, delivered, refunded, cancelled), items, tracking, refund method, and whether it can still be cancelled. Use whenever a customer mentions a return they started — to cancel it, ask where the refund is, or check its status. Pass the order number (or email / RMA).",
    input_schema: { type: "object", properties: { order: { type: "string" }, email: { type: "string" }, rma: { type: "string" } } } },
  { name: "return_cancel", description: "CANCEL a return the customer started, RIGHT AWAY (no approval needed — it's the same as the Cancel button in the returns portal). Use it whenever the customer asks to cancel a return / decided to keep the items. It voids the prepaid label and closes the return in Shopify. Only works while the label hasn't been scanned by the carrier; if the package is already on its way, it says so. Do NOT escalate or leave a to-do for a return cancel — call this. Pass the order number (or rma), ticket_id, and an optional short reason.",
    input_schema: { type: "object", properties: { order: { type: "string" }, rma: { type: "string" }, ticket_id: { type: "string" }, reason: { type: "string" } } } },
  { name: "return_propose", description: "STAGE a return with a prepaid return label for Jose's one-click approval (nothing happens until it's applied). Use when the customer can't or won't use the returns portal themselves, asks us to send them a label, OR is outside the return window and we agreed to an exception in this thread (our earlier reply in the conversation already offered it — that reply was approved by Jose when it was sent, so the exception is approved; works past the window). When the customer answers the question we asked (e.g. refund vs store credit), call this right away in that reply — never leave the label as a to-do. On apply it creates the return in Shopify, buys the ShipStation label, and attaches the label PDF to your reply automatically. Pass the order number, items [{title or sku, quantity, reason}], refund_method ('original' or 'store_credit'), and ticket_id. In the reply, say the label is attached and the refund is issued once the package is delivered back to us — don't quote an amount.",
    input_schema: { type: "object", properties: { order: { type: "string" }, items: { type: "array", items: { type: "object", properties: { title: { type: "string" }, sku: { type: "string" }, quantity: { type: "number" }, reason: { type: "string" } } } }, refund_method: { type: "string" }, ticket_id: { type: "number" } }, required: ["order", "items"] } },
  { name: "customer_history", description: "What we already know about THIS customer across every past ticket: previous conversations (subject, date, outcome), every store credit / replacement / discount already given, and how many goodwill credits they have received. CALL THIS before offering any goodwill credit, replacement, or refund, and whenever a customer says 'again', 'last time', 'second time', or references a previous order or issue. The non-PP 50% missing-items credit is ONE TIME per customer — if goodwill_credits_given is 1 or more, do NOT offer it again; escalate instead.",
    input_schema: { type: "object", properties: { email: { type: "string" } }, required: ["email"] } },
  { name: "buzzin_recent_tickets", description: "List recent Buzzin tickets (newest first): id, subject, customer, brand, status, whether the customer is waiting.",
    input_schema: { type: "object", properties: { limit: { type: "number" } } } },
  { name: "buzzin_ticket_conversation", description: "Read the full message thread of one Buzzin ticket by id.",
    input_schema: { type: "object", properties: { ticket_id: { type: "string" } }, required: ["ticket_id"] } },
];
async function runTool(name, input) {
  try {
    if (name === "shopify_lookup_order") return await shopifyLookupOrder(input.query);
    if (name === "shopify_check_stock") return await shopifyCheckStock(input.query, input.brand);
    if (name === "product_info") { const key = /outlet|lbo/i.test(String(input.brand || "")) ? "lbo" : "lb"; const r = await require("./catalog").search(key, String(input.query || ""), { path: String(input.product_url || "") }); return r || { note: "Product knowledge isn't loaded yet — use shopify_check_stock." }; }
    if (name === "buzzin_propose_profile_email_fix") return await buzzinProposeProfileEmailFix(input);
    if (name === "shopify_check_subscription") return await shopifyCheckSubscription(input.email, input.brand, input.phone);
    if (name === "shipstation_lookup") return await shipstationLookup(input.query);
    if (name === "shipstation_propose_change") return await shipstationProposeChange(input);
    if (name === "shopify_propose_email_change") return await shopifyProposeEmailChange(input);
    if (name === "shopify_propose_replacement") return await shopifyProposeReplacement(input);
    if (name === "shopify_check_discount") { const st = storeFromOrderOrBrand(input.order, input.brand || "Larkspur Baby"); const outlet = st && /outlet/i.test(st.brand || "");
      return await require("./discounts").check(outlet ? "LBO" : "LB", String(input.code || ""), { codes: [String(input.code || "")] }); }
    if (name === "shopify_propose_discount") return await shopifyProposeDiscount(input);
    if (name === "shopify_propose_order_edit") return await shopifyProposeOrderEdit(input);
    if (name === "shopify_propose_cancel") return await shopifyProposeCancel(input);
    if (name === "shopify_propose_refund") return await shopifyProposeRefund(input);
    if (name === "shopify_propose_store_credit") return await shopifyProposeStoreCredit(input);
    if (name === "customer_history") return await customerHistory(input.email);
    if (name === "return_propose") return await returnPropose(input);
    if (name === "return_lookup") return await returnLookup(input);
    if (name === "return_cancel") return await returnCancel(input);
    if (name === "buzzin_recent_tickets") {
      const d = await db(`SELECT id, subject, brand, status, customer_email, last_message_at,
                                 (last_inbound_at IS NOT NULL AND (last_outbound_at IS NULL OR last_inbound_at > last_outbound_at)) AS customer_waiting
                            FROM hd_tickets WHERE NOT spam ORDER BY last_message_at DESC NULLS LAST LIMIT $1`, [Math.min(Number(input.limit) || 10, 50)]);
      return d.rows.map((t) => ({ id: String(t.id), subject: t.subject, brand: t.brand, status: t.status, customer: t.customer_email, last: t.last_message_at, customer_waiting: t.customer_waiting }));
    }
    if (name === "buzzin_ticket_conversation") {
      const d = await db(`SELECT from_agent, internal, sender_email, body_text, at FROM hd_messages WHERE ticket_id=$1 ORDER BY at ASC`, [String(input.ticket_id)]);
      return d.rows.map((m) => ({ from: m.sender_email, from_agent: m.from_agent, internal: m.internal, at: m.at, text: core.stripQuoted(m.body_text).text.slice(0, 2500) }));
    }
    return { error: `unknown tool ${name}` };
  } catch (e) { return { error: e.message }; }
}

/* ---------------- Agentic helpers ---------------- */
async function agentLoop(messages, maxSteps) {
  const SYS = await systemPrompt();
  for (let step = 0; step < (maxSteps || 8); step++) {
    const resp = await anthropic.messages.create({ model: CLAUDE_MODEL, max_tokens: 4000, system: SYS, tools: TOOLS, messages });
    messages.push({ role: "assistant", content: resp.content });
    if (resp.stop_reason === "tool_use") {
      const results = [];
      for (const b of resp.content) if (b.type === "tool_use") results.push({ type: "tool_result", tool_use_id: b.id, content: JSON.stringify(await runTool(b.name, b.input || {})).slice(0, 20000) });
      messages.push({ role: "user", content: results });
      continue;
    }
    return resp.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
  }
  // Step budget hit while the model was still mid-tool-use. Make ONE final call that forbids
  // NEW tool calls (tools stay declared so the tool_use/tool_result history stays valid), forcing
  // a real answer instead of "" — which downstream would surface as "category: unknown".
  try {
    const fin = await anthropic.messages.create({ model: CLAUDE_MODEL, max_tokens: 4000, system: SYS, tools: TOOLS, tool_choice: { type: "none" }, messages });
    const t = fin.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
    if (t) return t;
  } catch (e) { console.error("agentLoop finalize failed:", e.message); }
  return "";
}
const histories = new Map();
const keyFor = (c, t) => `${c}:${t || "root"}`;
function trimHistory(h) { if (h.length <= 30) return h; let s = h.length - 30; while (s < h.length && !(h[s].role === "user" && typeof h[s].content === "string")) s++; return s < h.length ? h.slice(s) : h.slice(-2); }
async function respond(userText, histKey) {
  const history = histories.get(histKey) || [];
  history.push({ role: "user", content: userText });
  const text = (await agentLoop(history, 6)) || "Sorry — I got stuck. Mind rephrasing?";
  histories.set(histKey, trimHistory(history));
  return text;
}
function parseJSON(s) { try { const a = s.indexOf("{"), b = s.lastIndexOf("}"); return JSON.parse(s.slice(a, b + 1)); } catch { return null; } }


// ---- Default rules. On first boot these are copied into the database as policy key "rules";
// after that the console's Policies page is the source of truth and this block is only a fallback.
const DEFAULT_RULES =
  `REPLACEMENTS ARE ORDER EDITS, NOT NEW ORDERS: when a customer chooses a replacement for an out-of-stock, wrong or unwanted item on an order that has NOT shipped, edit the existing order — remove the old line and add the item they chose (shopify_propose_order_edit); the customer is never charged extra, and if the new item is cheaper the difference is refunded. Never create a separate replacement or additional order for this. A separate no-charge replacement order is only for a package that already SHIPPED and was lost or damaged (Package Protection). ` + `LOCAL PICKUP (Larkspur Baby and Larkspur Baby Outlet): pickup is available Monday through Friday, 8:30am to 2:00pm Central. No call or appointment needed. Address: 1400 S Sherman St, Suite 106, Richardson, TX 75081. Tell the customer to look for the door with the Larkspur logo at Suite 106 and press the doorbell — one of our team will come out with the package. Our doors stay locked for the safety of our staff, so the doorbell is the way in. No pickup on weekends. If the customer asks about pickup windows, give these hours — there are no separate morning/afternoon windows any more. IGNORE any older pickup windows (10–12, 2–3, call-ahead, appointment) that appear in earlier messages of the thread or in previous drafts: they are out of date; these hours are the only correct ones. Pickup needs no scheduling, so never ask the customer to pick a slot or promise to confirm a time. ` +
  `PRODUCT FACTS (all three brands): our fabric blend is 95% bamboo viscose and 5% spandex. Our products are NOT OEKO-TEX certified — if a customer asks about OEKO-TEX or any certification, answer honestly that our products are not OEKO certified; NEVER claim a certification we do not hold. ` +
  `RETURNED TO SENDER / UNDELIVERABLE (the package physically came BACK to us — carrier "return to sender," bad/incomplete address, unclaimed at pickup): we can RESHIP at no cost or REFUND the order total minus original shipping — offer the reship first. This applies to any customer (we have the package in hand). Money/inventory move → escalate=true; draft states it confidently. ` +
  `PACKAGE PROTECTION IS A PAID BENEFIT — TIER EVERY lost / not-received / missing-items case by whether the order HAS it. A free full reshipment/replacement, full refund, or full store credit is a PACKAGE-PROTECTION benefit ONLY. For a customer WITHOUT Package Protection you must NEVER offer a free reship, refund or store credit for a STOLEN or MARKED-DELIVERED-BUT-NOT-RECEIVED package — we are not responsible for those when the order has no Package Protection (exception: a package still NOT delivered 14+ days after shipping gets a replacement or store credit for everyone); point them to the carrier's claim process instead (USPS: https://www.usps.com/help/claims.htm and Missing Mail search https://www.usps.com/help/missing-mail.htm; UPS/FedEx: their claims pages) and offer to share the tracking number and proof of shipment for their claim. (Missing ITEMS from a delivered box still follow the missing-items rule below.) Handing non-PP customers the same remedy as PP customers removes the reason to buy protection, so hold this line: stay warm and empathetic and be proactive to prevent bigger issues, but uphold the policy. ALWAYS check the order's line items for a "Package Protection" SKU (shopify_lookup_order) to know which tier applies; if PP presence is unclear, escalate rather than assume it is there. ` +
  `"MARKED DELIVERED BUT NOT RECEIVED" (tracking says delivered, customer says it never came): STEP 1 — on their FIRST report, do NOT issue OR promise anything. Empathize and explain that carriers (especially USPS) sometimes scan a package delivered early or in error; ask them to give it up to 24 hours and check the mailbox, around the property, and with household/neighbors, and if it still hasn't arrived by the END OF THE NEXT BUSINESS DAY, to reply back and we'll go from there. In this first message make NO remedy commitment: do NOT say "we'll make it right," do NOT imply or promise a refund, replacement, or reship, and do NOT mention any credit. This first reply is guidance only → escalate=false. STEP 2 — ONLY once they have waited and come back to say it STILL hasn't arrived: WITH Package Protection → offer their CHOICE of a STORE CREDIT or a RESHIPMENT of the order; WITHOUT Package Protection → kindly explain that the order didn't include Package Protection, so we can't replace or refund a package the carrier marked delivered; guide them to file a claim with the carrier (USPS: https://www.usps.com/help/claims.htm, Missing Mail: https://www.usps.com/help/missing-mail.htm) and to check with neighbors/local post office (NO reship, NO refund, NO credit → escalate=false). WITH PP, Step 2 = money move → escalate=true (note the amount). ` +
  `MISSING ITEMS (order arrived but some items are missing): STEP 1 — first ask (unless already answered) whether the PACKAGING was damaged or looked tampered with, and exactly WHICH item(s) are missing. STEP 2 — tier by Package Protection: WITH PP → a STORE CREDIT for the missing items OR RESHIP the missing items (their choice); WITHOUT PP → the MOST we can offer is a 50% STORE CREDIT for the value of the MISSING items only. Resolution = money move → escalate=true (note the amount). ` +
  `LOST IN TRANSIT / STOLEN (tracking stalled or never delivered, or a confirmed porch theft): same tiering — WITH PP resolve per Package Protection (reship if in stock, else store credit); Lost in transit 14+ days after shipping (not delivered) → replacement or store credit for EVERY customer, PP or not; a stolen / marked-delivered package WITHOUT PP → guide them to the carrier claim (USPS: https://www.usps.com/help/claims.htm) → escalate=false. With PP it is a money move → escalate=true. Customers can also file these claims themselves in our returns portal (Package Protection claim / Package not delivered). ` +
  `CRITICAL — the draft must be a COMPLETE, decisive answer the customer can act on NOW: never write "we'll be in touch," "we'll follow up shortly," or "finalizing the details," and never defer to later. ` +
  `PACKAGE PROTECTION CLAIM MECHANICS — for a PP customer the resolutions are RESHIPMENT/replacement or STORE CREDIT only; NEVER a refund on a PP claim, even if they ask. Before promising a reship, confirm the items are in stock (shopify_check_stock); if the exact item is out of stock, offer store credit or an in-stock alternative instead. (Whether PP applies vs. the non-PP 50% good-faith ceiling is set by the tiered flows above.) ` +
  `RETURNS — pick the portal from the ORDER-NUMBER PREFIX and send the link in the same reply (never say you're "confirming the correct link" or "will follow up"). Match the LONGEST prefix (check LBO before LB): "LBO" = Larkspur Baby Outlet → returns portal https://returns.larkspurbabyoutlet.com/ ; "LB" = Larkspur Baby → returns portal https://returns.larkspurbaby.com/ (Loop is retired — never send a loopreturns.com link). We do returns, NOT exchanges (for a different size/color, they return for a refund or store credit and place a new order). ` +
  `LARKSPUR OUTLET (LBO) & BUMBUNNY (BB) RETURN POLICY — same terms for both: returns must be requested within 7 DAYS of delivery; items unworn, unwashed, in original condition with tags & original packaging; refund to original payment method (original shipping is NOT refunded); NO exchanges; a return-label fee (by weight/contents) is deducted from the refund; refunds post 3–4 business days after the return is received & approved; drop off within 28 days. Sale items and damage/Package-Protection handling for LBO/BB are not yet defined → escalate those specific cases to Jose rather than assuming Larkspur's rules. Start every LBO return through the Outlet returns portal above. ` +
  `STOCK CHECKS — use the shopify_check_stock tool for the SPECIFIC product + size in question. NEVER judge availability from an order's line-item availableForSale — that only reflects the exact variant they already bought, NOT whether a given print/size is available for a replacement. Whenever a customer asks "is X available / what sizes do you have," or before you say ANY item/size is in or out of stock, call shopify_check_stock (pass the print/product name and the brand) and read that size's in_stock/qty. Do NOT tell a customer something is sold out unless shopify_check_stock shows in_stock=false for that exact size. ` +
  `DAMAGED/DEFECTIVE item (torn, ripped, broken snaps, holes): empathize and confirm which item(s). Use shopify_check_stock on that exact print + size BEFORE promising OR refusing a replacement — NEVER promise or deny based on the order alone. If a photo isn't provided yet, ask for one; if it's already attached, thank them (don't re-ask). Then branch on the stock-check result: IN STOCK (in_stock=true) → tell them a replacement of the same item is on its way. OUT OF STOCK (in_stock=false for that size) → do NOT promise the same item; instead warmly invite them to pick a different, IN-STOCK item as their free replacement and we'll ship that out (and offer store credit as an alternative if they'd prefer — a refund is only an option when the order does NOT include Package Protection; if it has Package Protection, the alternatives are replacement or store credit ONLY, never a refund). (Money/inventory move → escalate=true for Jose, but the customer-facing draft is the confident, correct resolution — same-item replacement if in stock, choose-an-in-stock-alternative if not.) ` +
  `CANCELLATIONS / ADDRESS CHANGES — RETENTION FIRST: never make cancelling easy and never confirm a cancellation yourself. Always find the reason first and try to solve it (customer retention is a top priority). If the shipping ADDRESS is wrong, do NOT cancel — offer to correct the shipping address (ask for the correct one, reassure it'll be updated before it ships). If they want to cancel an order that has NOT shipped: in ONE friendly reply, if their reason has an easy fix offer it in a sentence (wrong size → they can swap the size; wrong address → we'll fix it; ordered twice → we can cancel the extra), and then point them to the self-serve portal to cancel it themselves: give the brand's portal link, tell them to enter the order number + email and pick "Edit or cancel my order", and that it's refunded in full to the original payment. Set portal_redirect=true and escalate=false — do NOT stage shopify_propose_cancel and do NOT wait for Jose. Only stage shopify_propose_cancel + escalate when the portal can't do it for them: the customer says the portal didn't work, can't get into it, or is upset, or the order is partly shipped. If the order already shipped, it can't be cancelled: offer the return instead. Never state the order as cancelled yourself. ` +
  `EMAIL / NEWSLETTER SIGN-UP — when a customer asks to sign up for emails, to be added to the newsletter/mailing list, or whether they're already subscribed: FIRST call shopify_check_subscription with their email (pass the brand). Buzzin's record (buzzin.profiles) is the source of truth for sign-ups made through the website form and texts; Shopify's state may lag. If email_subscribed=true (or Shopify subscribed=true), warmly CONFIRM they're already on our list — do NOT tell them to sign up again (signing up again does NOT resend the welcome email). Only if neither shows a sign-up, give the quick steps: enter their email in the footer of the brand's website. ` +
  `"I DIDN'T GET THE WELCOME EMAIL / MY CODE": call shopify_check_subscription with their email and/or phone. If recent_messages shows the welcome email delivered=true, tell them it was sent (say when) to the address on file and to check the Promotions tab and spam folder; if usable_codes has their code, you MAY give them that exact code in the reply so they don't have to dig. If the email bounced or failed, or the address on file looks mistyped, say so kindly, ask them to confirm the right email, and set escalate=true so Jose can fix it. Never invent a code. Info answer → escalate=false unless it bounced/failed. ` +
  `DISCOUNTS / COUPONS / 10% OFF (info question, not a money move): the 10% off is for REGULAR-PRICED Larkspur Baby items only (customers get the code by signing up through the website footer). The MEGALODON SALE items have now MOVED to Larkspur Baby Outlet (LBO) — those are FINAL SALE and do NOT qualify for the 10%, any coupon, or any further discount. If a customer says the sign-up or discount link isn't working, reassure them warmly and point them to the footer sign-up. Do NOT invent or promise a specific code yourself (issuing a code is a money move → use shopify_propose_discount to stage one for Jose's approval only if a courtesy is warranted); but you CAN and SHOULD state this policy directly. ` +
  `FREE SHIPPING (Larkspur Baby): free shipping is available on ALL US Larkspur Baby orders of $75+ USD AFTER DISCOUNTS — i.e., the order subtotal AFTER any codes/discounts must be $75 or more. It applies AUTOMATICALLY at checkout once the threshold is met — the customer doesn't need a code. State this warmly and decisively. LARKSPUR BABY OUTLET has NO free shipping — its prices are already low, and free shipping isn't offered there at this time (no threshold, no code). Say so kindly, and mention that our main store, Larkspur Baby (https://www.larkspurbaby.com), has free shipping on US orders of $75+ — no code needed, it applies automatically at checkout once the cart reaches $75. ` +
  `SHIPPING, TRACKING & DELIVERY STATUS — use shipstation_lookup (order number or email) for the live, authoritative fulfillment status: whether it shipped, carrier/service, tracking number, ship date, the ship-to address on file, and whether it can still be changed. Use it for any "where's my order / tracking / did it ship" question and BEFORE promising any shipping change. ` +
  `SHIPPING ADDRESS CORRECTION — this is something you HANDLE, not escalate. When the customer gives you the corrected address and the order has NOT shipped, call shipstation_propose_change (action=update_address with the new street1/city/state/postal_code; 2-letter state code) to STAGE the fix for Jose's one-click approval — it updates BOTH ShipStation and Shopify so they stay in sync. IMPORTANT: a brand-new order often hasn't synced to ShipStation yet, so shipstation_lookup may say "no ShipStation order found" — that is NOT a reason to skip the tool or hand it to Jose manually. Still call shipstation_propose_change; it corrects Shopify now and ShipStation imports the fix on sync (and re-checks ShipStation at Apply time). To confirm "not shipped," you can use the Shopify order's fulfillment status (UNFULFILLED = safe to change) — you don't need ShipStation to have it. Only when the order is already FULFILLED/SHIPPED do you explain it can't be redirected and lay out options. Tell the customer we're getting it updated (never say it's done). Retention-first — fix the address, don't cancel. ` +
  `PACKAGE PROTECTION REPLACEMENT — when the correct PP resolution is a replacement and the items are IN STOCK (confirm with shopify_check_stock), call shopify_propose_replacement (pass the original order number; optionally items:[{sku,quantity}] for a partial) to STAGE a no-charge replacement order for Jose's approval. Tell the customer their replacement is on its way; do NOT quote a new order number until it's approved. (This is the PP "replacement" path; store credit remains the alternative — and remember non-PP customers do NOT get a free replacement.) ` +
  `GOODWILL DISCOUNTS / COURTESY FREE SHIPPING — when you've decided a discount or a free-shipping courtesy is warranted, call shopify_propose_discount (kind=percentage|fixed|free_shipping; route by order number or brand) to STAGE a single-use code for Jose's approval. Do NOT invent or promise a specific code yourself — stage it, and tell the customer a code is on the way once approved. Any discount/credit is still a money move → escalate=true. ` +
  `STORE CREDIT — this is something you ISSUE, not just promise. Whenever the resolution is STORE CREDIT (a Package Protection lost/stolen/not-received credit, the non-PP one-time 50% missing-items credit, or any approved goodwill credit), call shopify_propose_store_credit (pass amount in dollars + the order number, and ticket_id) to STAGE NATIVE Shopify store credit on the customer's account for Jose's one-click approval. This adds REAL credit to their account balance — it is NOT a code. So word your reply accordingly: tell the customer we're adding $X in store credit to their account (this email) and it applies automatically at checkout when they're signed in — NEVER say "your code" or "a code is on the way" for store credit, and never promise it's done (say we're getting it added). Store credit for items ALWAYS includes the sales tax the customer paid on them (exactly like a return or refund) — so for items, pass order + items (+ percent: 50 for the non-PP missing-items case) and let the tool work out the amount; never quote an item's price without its tax. For a whole Package-Protection lost order use the order's paid total. Quote the customer the exact amount the tool returns. Money move → escalate=true. ` +
  `LARKSPUR VIP CLOSING — on Larkspur Baby / Larkspur Baby Outlet replies that are POSITIVE or NEUTRAL (order status, sizing, product questions, a resolved happy customer), END by inviting them to join our VIP group: "To stay on top of all things Larkspur — discounts, deals, and to be the first to know — join our VIP group: https://www.facebook.com/groups/larkspurcircle". NEVER add it when the customer is upset, when the ticket is a complaint, damage, lost/not-received or refund case, or when escalate=true — an invitation at the bottom of a complaint reads as tone-deaf. Never for Bumbunny. `;


/* ======================================================================================================
 *  DRAFTING — from Buzzin's own tables
 * ====================================================================================================== */
const DRAFT_ON = (process.env.DRAFT_LOOP || "on").toLowerCase() === "on";
const SWEEP_MS = (Number(process.env.DRAFT_SWEEP_MIN) || 5) * 60 * 1000;
const MAX_AGE_DAYS = Number(process.env.DRAFT_MAX_AGE_DAYS) || 14;
const JUNK_TAGS = core.JUNK_TAG_SET;
const NOREPLY_RE = /(^|[._-])(no-?reply|donotreply|mailer-daemon|postmaster|notifications?|bounces?)@/i;

async function loadTicket(id) { return (await db(`SELECT * FROM hd_tickets WHERE id=$1`, [id])).rows[0] || null; }
async function loadThread(id) { return (await db(`SELECT * FROM hd_messages WHERE ticket_id=$1 ORDER BY at ASC, id ASC`, [id])).rows; }

// Photos the customer sent: bytes for the model (so she can SEE the damage), signed links for the card.
async function imagesFor(msgs) {
  const out = [];
  for (const m of msgs) {
    if (m.from_agent || m.internal) continue;
    (m.attachments || []).forEach((a, i) => {
      if (/^image\//i.test(a.content_type || "") || /\.(jpe?g|png|gif|webp|heic)$/i.test(a.name || "")) out.push({ mid: m.id, idx: i, name: a.name, content_type: a.content_type, url: core.attachmentUrl(PUBLIC_URL, m.id, i) });
    });
  }
  return out;
}
async function imageBlocks(images, max = 4) {
  const blocks = [];
  for (const im of images.slice(-max)) {
    try {
      const a = await core.fetchAttachment(im.mid, im.idx);
      const ct = String(a.content_type || "").toLowerCase();
      if (!/^image\/(jpeg|png|gif|webp)$/.test(ct) || a.buffer.length > 4.5 * 1024 * 1024) continue;
      blocks.push({ type: "image", source: { type: "base64", media_type: ct, data: a.buffer.toString("base64") } });
    } catch (e) { /* a photo we can't fetch is just described in text */ }
  }
  return blocks;
}

const isAddrTicket = (t) => (t.tags || []).includes("address-verification") && !!t.order_number;
// Customer answered the address email: hand what they said to Stockroom (same database). Stockroom updates the order
// in Shopify and moves it from Address issues back to the shipping queue.
async function passAddressReply(t, r) {
  const a = r && r.address_reply;
  if (!isAddrTicket(t) || !a || !["confirm", "new_address"].includes(a.action)) return;
  if (a.action === "new_address" && !(a.address && a.address.address1 && a.address.zip)) return;
  try {
    await db(`INSERT INTO ship_addr_replies (order_num, ticket_id, action, address, note) VALUES ($1,$2,$3,$4,$5)`,
      [String(t.order_number).replace(/^#/, ""), String(t.id), a.action, a.action === "new_address" ? JSON.stringify(a.address) : null, String(r._customer || "").slice(0, 500)]);
    await core.addNote({ ticketId: t.id, text: a.action === "confirm" ? `📦 Customer confirmed the address — Stockroom will release order ${t.order_number} to ship.` : `📦 New address sent to Stockroom for order ${t.order_number}: ${[a.address.address1, a.address.address2, a.address.city, a.address.provinceCode, a.address.zip].filter(Boolean).join(", ")}. It updates Shopify and moves the order back to the shipping queue.`, who: "Emily" });
  } catch (e) { console.error(`ticket ${t.id}: address reply → Stockroom failed:`, e.message); }
}
async function draftForTicket(t, force, guidance) {
  if (!anthropic) throw new Error("ANTHROPIC_API_KEY not set");
  const rulesText = await core.policyText("rules", DEFAULT_RULES);
  const msgs = await loadThread(t.id);
  const pub = msgs.filter((m) => !m.internal);
  const lastPub = pub[pub.length - 1];
  if (!force && (!lastPub || lastPub.from_agent)) return { category: "answered", _skip: true };
  const lastCustomer = [...pub].reverse().find((m) => !m.from_agent);
  const lastCustomerTime = lastCustomer ? new Date(lastCustomer.at).getTime() : 0;
  const prior = (await db(`SELECT created_at FROM emily_drafts WHERE ticket_id=$1 ORDER BY id DESC LIMIT 1`, [String(t.id)])).rows[0];
  if (!force && prior && new Date(prior.created_at).getTime() >= lastCustomerTime) return { category: "dup", _skip: true };

  const images = await imagesFor(msgs);
  const convo = pub.map((m) => {
    const n = (m.attachments || []).length;
    return `${m.from_agent ? "[AGENT]" : "[CUSTOMER]"}${n ? ` [${n} attachment(s)]` : ""} ${core.stripQuoted(m.body_text).text.slice(0, 4000)}`;
  }).join("\n---\n");
  const lastMsg = lastCustomer ? core.stripQuoted(lastCustomer.body_text).text : "";
  const custImages = images.filter((im) => lastCustomer && im.mid === lastCustomer.id);
  const brand = t.brand || core.brandForAddress(t.mailbox) || "?";
  const instruction =
    `NEW SUPPORT TICKET to triage and (if it's real customer service) draft a reply for.\n` +
    `Subject: ${t.subject}\nCustomer: ${t.customer_email || t.customer_name || "(no email)"}\nBrand: ${brand}\n${t.channel === "facebook" || t.channel === "instagram" ? `Channel: ${t.channel === "instagram" ? "Instagram" : "Facebook Messenger"} direct message — reply like a DM: short, warm, plain text (no email greeting block or long sign-off, no markdown). We don't have their email; if you need to find their order, ask for the order number or the email they ordered with.\n` : ""}Ticket ID: ${t.id} (pass this as ticket_id to any shipstation_propose_change / shopify_propose_replacement / shopify_propose_discount / shopify_propose_store_credit call)\n\nConversation:\n${convo}\n\n` +
    (custImages.length ? `IMPORTANT: the customer's latest message INCLUDES ${custImages.length} photo(s), shown to you below. Look at them: identify the item and describe what you see (which product, where the damage is, whether it is a defect or wear) in one sentence of your escalate_reason or draft reasoning. Do NOT ask them to send a photo again. ` : ``) +
    `Follow your playbook. If the message references an order, use shopify_lookup_order first. ` +
    `Before offering ANY goodwill credit, replacement, discount or refund, call customer_history with the customer's email — if they already received the one-time 50% good-faith credit, do not offer it again; escalate instead. ` +
    rulesText + `\n` +
    (guidance ? `⭐ ADDITIONAL INSTRUCTIONS FROM JOSE for THIS draft (highest priority — apply them to the wording/offer; Jose owns the business, so these override the default policies above for THIS ticket only — if he asks for something the policy normally forbids (e.g. a free-shipping or discount code on an Outlet order), do it as a one-time exception: call the matching tool to stage it and write the reply around it. Do not refuse or argue with his instruction. Money/inventory moves are still staged for his approval with escalate=true): ${guidance}\n` : ``) +
    `Then reply with ONLY a JSON object (no prose, no code fences):\n` +
    `{"category":"cs|spam|business|unclear","intent":"tracking|subscription|sizing_care|returns_info|policy_info|damage|lost|missing_items|cancel_or_address|discount|oos_reply|other",` +
    `"sentiment":"positive|neutral|upset","tags":["up to 3 short lowercase tags"],"escalate":true|false,` +
    `"escalate_reason":"short reason or empty","oos_choice":"replacement|credit|refund|none","portal_redirect":true|false,` +
    `"todo":["anything this reply PROMISES that no tool you called will actually do — e.g. 'send a manual return label for the 4 XL sleep sacks', 'ship the missing bonnet' — a person does these by hand; empty if none. Returns: send the returns portal link, or if we must make the label for them use return_propose; to cancel a return they started use return_cancel — don't list returns here. NEVER list something YOU will do with a tool once the customer answers (e.g. 'make the return label once they pick refund or store credit') — that's your job on their next reply, not a person's. For refunds/credits/discounts/cancellations/address changes use the matching tool instead of promising."],` +
    `"draft":"the full customer-ready reply if category is cs, else empty"` +
    (isAddrTicket(t) ? `,"address_reply":{"action":"confirm|new_address|unclear","address":{"name":"","address1":"","address2":"","city":"","provinceCode":"2-letter","zip":""}}` : ``) + `}\n` +
    (isAddrTicket(t) ? `address_reply: this ticket is our "please confirm your shipping address" email for order ${t.order_number || ""}. Read the customer's LATEST message: action=confirm if they say the address we have is right; action=new_address if they give a corrected or more complete address (fill every field of the FULL new address, keeping parts they didn't change from the address in our email — e.g. they only add the apartment number); action=unclear otherwise. Your draft should thank them and say the order will ship to that address. ` : ``) +
    `intent = the ONE thing the customer needs. oos_choice = only when the customer is answering an out-of-stock options email; which option they picked. ` +
    `Escalate=true for refunds/discounts/credits, order edits/cancellations, angry/sensitive cases, or low confidence — EXCEPT a portal_redirect reply (sending the customer to the self-serve portal), which is escalate=false.`;
  const content = [{ type: "text", text: instruction }];
  if (custImages.length) content.push(...await imageBlocks(custImages));
  const convoMsgs = [{ role: "user", content }];
  let text = await agentLoop(convoMsgs, 8);
  let parsed = parseJSON(text);
  if (!parsed) {
    // Ask for the JSON in the SAME conversation, with no new tool calls — starting over would redo every lookup
    // and stage every action (codes, credits…) a second time.
    console.error(`ticket ${t.id}: draft pass 1 returned no parseable JSON — asking for the JSON in the same conversation.`);
    const ask = { type: "text", text: "Now return ONLY the JSON object described in the first message — the actions you already staged stay as they are; don't call any tools, no prose, no code fences." };
    const last = convoMsgs[convoMsgs.length - 1];
    if (last.role === "user") last.content = (Array.isArray(last.content) ? last.content : [{ type: "text", text: String(last.content) }]).concat(ask);
    else convoMsgs.push({ role: "user", content: [ask] });
    try {
      const SYS = await systemPrompt();
      const fin = await anthropic.messages.create({ model: CLAUDE_MODEL, max_tokens: 4000, system: SYS, tools: TOOLS, tool_choice: { type: "none" }, messages: convoMsgs });
      parsed = parseJSON(fin.content.filter((b) => b.type === "text").map((b) => b.text).join("\n"));
    } catch (e) { console.error(`ticket ${t.id}: JSON follow-up failed:`, e.message); }
    if (!parsed) console.error(`ticket ${t.id}: draft failed — no JSON after the follow-up. Last text: ${String(text).slice(0, 300)}`);
  }
  if (parsed) { parsed._customer = lastMsg.slice(0, 1400); parsed._images = custImages; }
  return parsed;
}

/* ---- the per-ticket pipeline: draft → log → note → tags → auto-send or approval card ---- */
const inFlight = new Set();
const debounces = new Map();
async function handleTicket(ticketId, { force = false, guidance = "" } = {}) {
  const id = String(ticketId);
  if (inFlight.has(id)) return { skipped: "busy" };
  inFlight.add(id);
  try {
    const t = await loadTicket(id);
    if (!t) return { skipped: "missing" };
    if (!force) {
      if (t.spam || t.status === "closed") return { skipped: "spam/closed" };
      if ((t.tags || []).some((x) => JUNK_TAGS.includes(x))) return { skipped: "junk" };
      if (NOREPLY_RE.test(t.customer_email || "")) { await core.addTags(id, ["automated"]); return { skipped: "no-reply sender" }; }
      if (t.last_inbound_at && Date.now() - new Date(t.last_inbound_at).getTime() > MAX_AGE_DAYS * 86400000) return { skipped: "too old" };
    }
    if (guidance) ownerOverride.add(String(t.id));
    let r; try { r = await draftForTicket(t, force, guidance); } finally { ownerOverride.delete(String(t.id)); }
    if (!r || !r.category) {
      // Don't fail silently: actions she staged on the way are orphaned (no draft to approve them with) — retire them,
      // and leave a note so whoever asked sees it didn't work.
      const n = await supersedeStale(id, "Emily", { all: true });
      await core.addNote({ ticketId: id, text: `⚠️ Emily couldn't finish this draft${guidance ? ` (your notes: "${String(guidance).slice(0, 200)}")` : ""}. ${n ? `The ${n} action(s) she started were cancelled so nothing doubles up. ` : ""}Try Redraft again.`, who: "Emily" }).catch(() => {});
      return { skipped: "no result" };
    }
    if (r._skip) return { skipped: r.category };
    if (r.category !== "cs") {
      await core.addTags(id, [...(r.tags || []).slice(0, 2), "emily-skip"]);
      await core.audit({ ticketId: id, kind: "emily-skip", detail: `classified as ${r.category}`, who: "Emily" });
      await logDraft(t, r);
      return { category: r.category };
    }
    await logDraft(t, r);
    await closeOosCase(t, r);
    await passAddressReply(t, r);
    if (r.draft) {
      const flag = r.escalate ? ` — 🛑 NEEDS APPROVAL: ${r.escalate_reason || "review"}` : "";
      await core.addNote({ ticketId: id, text: `✍️ Emily's suggested reply${flag}\n\n${r.draft}`, who: "Emily" });
    }
    await core.addTags(id, [...(r.tags || []).slice(0, 3), "emily-drafted"]);
    await core.audit({ ticketId: id, kind: "emily-draft", detail: `${r.intent || "cs"}${r.escalate ? ` · needs approval: ${r.escalate_reason || ""}` : ""}`, who: "Emily" });
    if (r.portal_redirect && !r.escalate) await core.addTags(id, ["portal-redirect"]);
    if (await portalAutoEligible(t, r)) await autoSend(t, r, { close: true });
    else if (await autoSendEligible(t, r)) await autoSend(t, r);
    else await postApprovalCard(t, r);
    return { category: "cs", escalate: !!r.escalate, intent: r.intent };
  } finally { inFlight.delete(id); }
}
// New inbound mail: wait 20s (people send twice), then draft.
function onInboundMessage(ticketId) {
  if (!DRAFT_ON || !anthropic) return;
  const id = String(ticketId);
  clearTimeout(debounces.get(id));
  debounces.set(id, setTimeout(() => { debounces.delete(id); handleTicket(id).catch((e) => console.error(`Emily draft ${id}:`, e.message)); }, 20000));
}
// Safety sweep: anything where the customer is waiting and Emily hasn't drafted since they wrote.
let sweepBusy = false;
// Emily only sweeps mail that arrived after she went live in Buzzin ("sweep_since"). Anything older was
// already handled by the previous Emily or is Jose's to pick up in the app — otherwise every restart would
// walk the whole backlog and flood Slack with cards. New replies on old tickets still count as new mail.
let sweepSince = null;
async function sweepFloor() {
  if (sweepSince) return sweepSince;
  const v = await core.setting("sweep_since", null);
  if (v) { sweepSince = new Date(v); return sweepSince; }
  sweepSince = new Date();
  try { await db(`INSERT INTO emily_settings (key,value,updated_by) VALUES ('sweep_since',$1::jsonb,'system') ON CONFLICT (key) DO NOTHING`, [JSON.stringify(sweepSince.toISOString())]); }
  catch (e) { console.error("sweep_since:", e.message); }
  console.log(`✍️  Emily sweep floor set: only mail after ${sweepSince.toISOString()}`);
  return sweepSince;
}
async function sweep() {
  if (sweepBusy || !DRAFT_ON || !anthropic || !pool) return;
  sweepBusy = true;
  try {
    const since = await sweepFloor();
    const r = await db(`SELECT t.id FROM hd_tickets t
                         WHERE NOT t.spam AND t.status='open' AND t.last_inbound_at IS NOT NULL
                           AND (t.last_outbound_at IS NULL OR t.last_inbound_at > t.last_outbound_at)
                           AND t.last_inbound_at > now() - ($1||' days')::interval
                           AND t.last_inbound_at > $3
                           AND NOT (t.tags && $2::text[])
                           AND NOT EXISTS (SELECT 1 FROM emily_drafts d WHERE d.ticket_id = t.id::text AND d.created_at >= t.last_inbound_at)
                         ORDER BY t.last_inbound_at ASC LIMIT 6`, [MAX_AGE_DAYS, JUNK_TAGS, since]);
    let n = 0;
    for (const row of r.rows) { try { const res = await handleTicket(row.id); if (res && res.category) n++; } catch (e) { console.error(`sweep ${row.id}:`, e.message); } }
    if (r.rows.length) console.log(`Emily sweep: ${r.rows.length} waiting · ${n} drafted`);
  } catch (e) { console.error("Emily sweep:", e.message); }
  finally { sweepBusy = false; }
}

/* ---- draft log, outcomes, auto-send, OOS closure ---- */
async function logDraft(t, r) {
  try {
    const todo = Array.isArray(r.todo) ? r.todo.filter((x) => x && String(x).trim()).slice(0, 6).map((x) => ({ what: String(x).trim().slice(0, 200), state: "open" })) : [];
    const ins = await db(`INSERT INTO emily_drafts (ticket_id,brand,customer_email,category,intent,sentiment,escalate,escalate_reason,draft,todo)
                          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [String(t.id), t.brand || null, t.customer_email, r.category, r.intent || null, r.sentiment || null, !!r.escalate, r.escalate_reason || null, r.draft || null, JSON.stringify(todo)]);
    r._draft_id = ins.rows[0].id;
  } catch (e) { console.error("logDraft:", e.message); }
}
async function recordOutcome(ticketId, outcome, finalText, by) {
  try { await db(`UPDATE emily_drafts SET outcome=$2, final_text=$3, decided_by=$4, decided_at=now()
                  WHERE id = (SELECT id FROM emily_drafts WHERE ticket_id=$1 AND outcome IS NULL ORDER BY id DESC LIMIT 1)`, [String(ticketId), outcome, finalText || null, by || null]); }
  catch (e) { console.error("recordOutcome:", e.message); }
}
async function closeOosCase(t, r) {
  if (!r.oos_choice || r.oos_choice === "none") return;
  try { await db(`UPDATE oos_cases SET status='resolved', resolution=$2, updated_at=now() WHERE ticket_id=$1 AND status IN ('offered','staged')`, [String(t.id), r.oos_choice]); } catch (e) {}
}
// Portal redirects: Emily points the customer to the self-serve portal, sends it, and closes the ticket (Settings → Emily).
const PORTAL_AUTO_DEFAULT = { enabled: true };
async function portalAutoEligible(t, r) {
  const cfg = Object.assign({}, PORTAL_AUTO_DEFAULT, await core.setting("portal_auto", {}) || {});
  if (!cfg.enabled || !r.portal_redirect || !r.draft || r.escalate || r.sentiment === "upset" || !t.customer_email) return false;
  if (!/returns\.larkspurbaby(outlet)?\.com|\/returns\/lbo?\b/i.test(r.draft)) return false;   // must actually contain the portal link
  try { const a = await db(`SELECT 1 FROM emily_actions WHERE ticket_id=$1 AND status='staged' AND created_at > now() - interval '10 minutes' LIMIT 1`, [String(t.id)]); if (a.rows.length) return false; } catch (e) { return false; }
  return true;
}
async function closeTicket(id, why) {
  await db(`UPDATE hd_tickets SET status='closed', updated_at=now(), reopened_at=NULL WHERE id=$1`, [String(id)]);
  await db(`INSERT INTO hd_events (ticket_id,kind,detail,user_name) VALUES ($1,'status',$2,'Emily')`, [String(id), `closed — ${why}`]).catch(() => {});
}
const AUTO_SEND_DEFAULT = { enabled: false, intents: ["tracking", "subscription", "sizing_care", "returns_info", "policy_info"] };
async function autoSendEligible(t, r) {
  const cfg = Object.assign({}, AUTO_SEND_DEFAULT, await core.setting("auto_send", {}) || {});
  if (!cfg.enabled || !r.draft || r.escalate || r.sentiment === "upset") return false;
  if (!(cfg.intents || []).includes(r.intent) || !t.customer_email) return false;
  try { const a = await db(`SELECT 1 FROM emily_actions WHERE ticket_id=$1 AND created_at > now() - interval '10 minutes' LIMIT 1`, [String(t.id)]); if (a.rows.length) return false; } catch (e) { return false; }
  return true;
}
async function autoSend(t, r, opts = {}) {
  await core.audit({ ticketId: t.id, kind: "emily-autosend", detail: `${r.intent || ""} — sent without approval${opts.close ? " (sent to the portal, ticket closed)" : ""}`, who: "Emily" });
  try {
    const s = await core.sendReply({ ticketId: t.id, text: r.draft, who: "Emily", via: "auto-send" });
    await core.addTags(t.id, ["emily-sent", "emily-auto"]);
    await recordOutcome(t.id, "auto_sent", r.draft, "Emily");
    if (opts.close) await closeTicket(t.id, "customer sent to the self-serve portal");
    if (app) await app.client.chat.postMessage({ channel: APPROVALS_CH, text: `Sent automatically · ticket ${t.id}`, blocks: [
      { type: "section", text: { type: "mrkdwn", text: `🤖 *Sent automatically${opts.close ? " · ticket closed (sent to the portal)" : ""}* · *${t.brand || s.mailbox}* · ticket ${t.id} — ${t.subject}\nCustomer: ${t.customer_email} · intent: \`${r.intent}\`` } },
      { type: "section", text: { type: "mrkdwn", text: `*Customer wrote:*\n>>> ${(r._customer || "").slice(0, 600)}` } },
      { type: "section", text: { type: "mrkdwn", text: `*Emily sent:*\n>>> ${String(r.draft).slice(0, 2000)}` } },
      { type: "context", elements: [{ type: "mrkdwn", text: `No money, no escalation, customer not upset. Change this under Settings → Emily in Buzzin. Say \`redraft ${t.id}\` to follow up.` }] },
    ] });
    console.log(`🤖 AUTO-SENT ticket ${t.id} (${r.intent}) to ${t.customer_email}`);
  } catch (e) { console.error(`auto-send failed for ${t.id}, falling back to approval:`, e.message); await postApprovalCard(t, r); }
}

/* ======================================================================================================
 *  APPROVALS — one decision path, reachable from Slack and from the app
 * ====================================================================================================== */
function fmtAge(iso) {
  if (!iso) return "unknown";
  const tms = new Date(iso).getTime();
  const opened = new Date(iso).toLocaleString("en-US", { timeZone: bzTZ(), month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const m = Math.floor((Date.now() - tms) / 60000), h = Math.floor(m / 60), d = Math.floor(h / 24);
  return `${opened} CT · ⏱ ${d >= 1 ? `${d}d ${h % 24}h ago` : h >= 1 ? `${h}h ${m % 60}m ago` : `${m}m ago`}`;
}
async function postApprovalCard(t, r) {
  if (!app) return;
  const status = r.escalate ? `🛑 *NEEDS APPROVAL* — ${r.escalate_reason || "review"}` : "✅ Draft ready";
  const header = `🎫 *${t.brand || "?"}* · Ticket ${t.id} — ${t.subject}\nCustomer: ${t.customer_email}\nOpened: ${fmtAge(t.created_at)}\n${status}\n<${PUBLIC_URL}/?ticket=${t.id}|Open in Buzzin>`;
  const blocks = [
    { type: "section", text: { type: "mrkdwn", text: header } },
    { type: "section", text: { type: "mrkdwn", text: `*Customer wrote:*\n>>> ${(r._customer || "(not captured)").slice(0, 1400)}` } },
  ];
  for (const im of (r._images || []).slice(0, 6)) blocks.push({ type: "image", image_url: im.url, alt_text: im.name || "customer photo" });
  blocks.push({ type: "section", text: { type: "mrkdwn", text: `*Emily's draft:*\n>>> ${(r.draft || "(none)").slice(0, 2600)}` } });
  if (r.draft && t.customer_email) {
    blocks.push({ type: "actions", elements: [
      { type: "button", style: "primary", text: { type: "plain_text", text: "✅ Approve & Send" }, action_id: "approve_send", value: String(t.id) },
      { type: "button", text: { type: "plain_text", text: "✏️ Edit & Send" }, action_id: "edit_send", value: String(t.id) },
      { type: "button", text: { type: "plain_text", text: "🔁 Redraft with notes" }, action_id: "redraft_input", value: String(t.id) },
      { type: "button", style: "danger", text: { type: "plain_text", text: "🗑 Skip" }, action_id: "skip", value: String(t.id) },
    ] });
  }
  try {
    const res = await app.client.chat.postMessage({ channel: APPROVALS_CH, text: header, blocks });
    if (r._draft_id) await db(`UPDATE emily_drafts SET slack_ch=$2, slack_ts=$3 WHERE id=$1`, [r._draft_id, APPROVALS_CH, res.ts]).catch(() => {});
  } catch (e) { console.error(`approval card failed (invite Emily to #cs-approvals?): ${(e.data && e.data.error) || e.message}`); }
}
async function latestDraft(ticketId) {
  return (await db(`SELECT * FROM emily_drafts WHERE ticket_id=$1 ORDER BY id DESC LIMIT 1`, [String(ticketId)])).rows[0] || null;
}
async function updateCard(d, text, blocks) {
  if (!app || !d || !d.slack_ts) return;
  try { await app.client.chat.update({ channel: d.slack_ch, ts: d.slack_ts, text, blocks }); } catch (e) {}
}
// The single decision function. Slack buttons and the app's buttons both land here.
async function decide({ ticketId, action, text, who, applyActions = [], overrides = {} }) {
  const id = String(ticketId);
  const d = await latestDraft(id);
  if (action === "redraft") {
    await supersedeStale(id, who, { all: true });
    if (d) await updateCard(d, "Redrafted", [{ type: "section", text: { type: "mrkdwn", text: `🔁 *Redrafted* · ticket ${id}${text ? ` — notes: "${String(text).slice(0, 160)}"` : ""} → new card below.` } }]);
    if (d && !d.outcome) await recordOutcome(id, "redrafted", null, who);
    const r = await handleTicket(id, { force: true, guidance: text || "" });
    return { ok: true, result: r };
  }
  if (!d || d.outcome) return { ok: false, error: d ? `that draft was already ${d.outcome}` : "no draft on this ticket — say redraft" };
  if (action === "skip") {
    await core.addTags(id, ["emily-skip-manual"]);
    await recordOutcome(id, "skipped", null, who);
    // A skipped draft's refund/cancel/edit/credit proposals are dropped too, so nobody approves them later by mistake.
    await supersedeStale(id, who, { all: true, reason: "Draft skipped — nothing was done" });
    await updateCard(d, "Skipped", [{ type: "section", text: { type: "mrkdwn", text: `🗑 *Skipped* · ticket ${id} · by ${who}` } }]);
    return { ok: true };
  }
  let body = action === "edit" ? String(text || "").trim() : String(d.draft || "");
  if (!body) return { ok: false, error: "nothing to send" };
  // Actions Emily proposed alongside the draft (discount code, store credit, address fix…) that the person ticked: do them first.
  const appliedNotes = [], codes = [];
  for (const aid of Array.isArray(applyActions) ? applyActions : []) {
    try { const r = await applyAction(String(aid), who, overrides && overrides[aid] ? overrides[aid] : null); appliedNotes.push(r.note); if (r.code) codes.push(r.code); }
    catch (e) { return { ok: false, error: `Couldn't apply "${aid}": ${e.message} — nothing was sent.` }; }
  }
  // Don't send a reply that promises something whose action just failed (e.g. "we're processing your refund" after the
  // refund errored). Fix or retry the action first — or edit the reply to say something else.
  if (action !== "edit") {
    try {
      const bad = (await db(`SELECT f.title, f.result FROM emily_actions f WHERE f.ticket_id=$1 AND f.status='failed' AND f.created_at >= $2::timestamptz - interval '15 minutes'
                               AND f.created_at > coalesce((SELECT max(p.created_at) FROM emily_drafts p WHERE p.ticket_id=f.ticket_id::text AND p.created_at < $2::timestamptz), '-infinity')
                               AND NOT EXISTS (SELECT 1 FROM emily_actions a WHERE a.ticket_id=f.ticket_id AND a.kind=f.kind AND a.status='applied' AND a.decided_at > f.created_at)`, [id, d.created_at])).rows;
      if (bad.length) return { ok: false, error: `"${bad[0].title}" failed (${String(bad[0].result || "").slice(0, 160)}) — the reply wasn't sent because it promises that. Retry the action, or edit the reply.` };
    } catch (_) {}
  }
  const filled = await fillPlaceholders(id, body, codes);
  if (filled.pending) return { ok: false, error: "The draft still has a {{DISCOUNT_CODE}} placeholder — tick the discount so it gets created, or edit the text." };
  body = filled.text;
  const pf = await pendingFiles(id);
  const s = await core.sendReply({ ticketId: id, text: body, who, via: action === "edit" ? "emily-edited" : "emily-approved", files: pf.map((f) => f.file_id) });
  if (pf.length) await markFilesSent(id);
  await core.addTags(id, ["emily-sent"]);
  await recordOutcome(id, action === "edit" ? "edited" : "approved", body, who);
  await supersedeStale(id, who);
  try { const tg = (await db(`SELECT tags FROM hd_tickets WHERE id=$1`, [String(id)])).rows[0]; if (tg && (tg.tags || []).includes("portal-redirect") && /returns\.larkspurbaby(outlet)?\.com/i.test(body)) await closeTicket(id, `customer sent to the self-serve portal (approved by ${who})`); } catch (_) {}
  await updateCard(d, `Sent to ${s.to}`, [
    { type: "section", text: { type: "mrkdwn", text: `✅ *Sent* → ${s.to} · from ${s.mailbox} · ticket ${id} · by ${who}` } },
    { type: "section", text: { type: "mrkdwn", text: `>>> ${body.slice(0, 2800)}` } },
  ]);
  return { ok: true, via: s.via, to: s.to, applied: appliedNotes, attached: pf.length };
}
// A person answered from the app while a draft was waiting — settle the draft so it doesn't linger.
async function onHumanReply(ticketId, text, who) {
  const d = await latestDraft(ticketId);
  if (!d || d.outcome) return;
  await recordOutcome(ticketId, "human_replied", text, who);
  await updateCard(d, "Answered in Buzzin", [{ type: "section", text: { type: "mrkdwn", text: `✍️ *Answered in Buzzin* by ${who} · ticket ${ticketId}` } }]);
}

/* ======================================================================================================
 *  OUT-OF-STOCK hand-off from Stockroom (cases land in oos_cases; Apply emails the customer)
 * ====================================================================================================== */
const OOS_ON = (process.env.OOS_LOOP || "on").toLowerCase() === "on";
const OOS_INTERVAL = (Number(process.env.OOS_INTERVAL_SEC) || 45) * 1000;
const OOS_AUTO_SEND = (process.env.OOS_AUTO_SEND || "on").toLowerCase() === "on";     // Stockroom emails go straight out — no Slack approval
const OOS_FOLLOWUP_HOURS = Number(process.env.OOS_FOLLOWUP_HOURS) || 48;
const money2 = (n) => Number(n || 0).toFixed(2);
const slackEsc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function mailboxForBrand(brand) { return core.mailboxForName(brand) || process.env.GORGIAS_FROM_ADDRESS || null; }
async function oosLoad(caseId) { const { rows } = await db(`SELECT * FROM oos_cases WHERE id=$1`, [caseId]); return rows[0] || null; }
function oosCardBlocks(c, note) {
  const email = c.customer_email, fromAddress = mailboxForBrand(c.brand);
  const text =
    `⚙️ *Out-of-stock email — order ${slackEsc(c.order_number)}*\n` +
    `📦❌ *Out of stock — send this to the customer?*\n` +
    `*Order ${slackEsc(c.order_number)}* · ${slackEsc(c.brand || "")} · ${slackEsc(c.item_name)} (${slackEsc(c.sku)}) · $${money2(c.item_value)}\n` +
    `*To:* ${slackEsc(c.customer_name || "")} &lt;${slackEsc(email || "no email on order")}&gt;  ·  from ${slackEsc(fromAddress || "?")}\n` +
    `Options offered: equal-value replacement · store credit $${money2(c.credit_value)} (+15%) · refund $${money2(c.item_value)}\n` +
    `*Subject:* ${slackEsc(c.email_subject || "About your order")}\n\n>>> ${slackEsc(c.email_text).slice(0, 2300)}`;
  const foot = note ? `${note}\n_Nothing is sent until you Apply._` : `_Proposed by Emily — nothing is sent until you Apply._`;
  const id = String(c.id);
  return [
    { type: "section", text: { type: "mrkdwn", text } },
    { type: "context", elements: [{ type: "mrkdwn", text: foot }] },
    { type: "actions", elements: [
      { type: "button", style: "primary", text: { type: "plain_text", text: "🚀 Apply" }, action_id: "oos_apply", value: id },
      { type: "button", text: { type: "plain_text", text: "✏️ Edit" }, action_id: "oos_edit", value: id },
      { type: "button", style: "danger", text: { type: "plain_text", text: "✖ Dismiss" }, action_id: "oos_dismiss", value: id },
    ] },
  ];
}
async function stageOosSend(c) {
  if (app) { await app.client.chat.postMessage({ channel: APPROVALS_CH, text: `Out-of-stock email — order ${c.order_number}`, blocks: oosCardBlocks(c) }); }
  try { await db(`UPDATE oos_cases SET status='staged', updated_at=now() WHERE id=$1`, [c.id]); }
  catch (e) { console.error(`OOS case ${c.id}: status update failed — ${e.message}`); }
}
async function oosRepostStaged() {
  if (!app) return;
  try {
    const { rows } = await db(`SELECT * FROM oos_cases WHERE status='staged' AND updated_at > now() - interval '3 days' ORDER BY created_at ASC`);
    for (const c of rows) await app.client.chat.postMessage({ channel: APPROVALS_CH, text: `Out-of-stock email — order ${c.order_number}`, blocks: oosCardBlocks(c, `🔄 Re-posted after an update — use *this* card; the earlier one for order ${slackEsc(c.order_number)} no longer works.`) });
    if (rows.length) console.log(`📦❌ OOS: re-posted ${rows.length} waiting card(s)`);
  } catch (e) { console.error("OOS re-post failed:", e.message); }
}
async function oosSendCase(caseId, who) {
  const { rows } = await db(`UPDATE oos_cases SET status='sending', updated_at=now() WHERE id=$1 AND status='staged' RETURNING *`, [caseId]);
  const c = rows[0];
  if (!c) { const cur = await oosLoad(caseId); throw new Error(cur ? `case #${caseId} is already ${cur.status}` : `case #${caseId} not found`); }
  const email = c.customer_email, fromAddress = mailboxForBrand(c.brand);
  try {
    if (!email) throw new Error("no customer email on this case");
    if (!fromAddress) throw new Error(`couldn't resolve a sending mailbox for brand "${c.brand}"`);
    const r = await core.sendNewEmail({ mailbox: fromAddress, to: email, subject: c.email_subject || "About your order", text: c.email_text, who: who || "Emily", tags: ["oos-offer", "emily"], name: c.customer_name });
    const itemList = Array.isArray(c.items) && c.items.length ? c.items.map((i) => `${i.qty}× ${i.name} (${i.sku})`).join(", ") : `${c.item_name} (${c.sku})`;
    await core.addNote({ ticketId: r.ticket_id, text: `[OOS-CASE #${c.id}] Out of stock on order ${c.order_number}: ${itemList} · total value $${money2(c.item_value)} · store-credit(+15%) $${money2(c.credit_value)}. Options offered: equal-value replacement / store credit +15% / refund. When the customer replies with their choice, apply that brand's policy and route the money/inventory move to Jose.`, who: "Emily" });
    await db(`UPDATE oos_cases SET status='offered', ticket_id=$2, sent_at=now(), updated_at=now() WHERE id=$1`, [c.id, String(r.ticket_id)]);
    await core.audit({ ticketId: r.ticket_id, kind: "oos-sent", detail: `order ${c.order_number}: ${itemList} → ${email}`, who: who || "Emily", target: `case ${c.id}` });
    return { c, note: `Sent out-of-stock email to ${email} · ticket ${r.ticket_id} (via ${r.via})` };
  } catch (e) {
    try { await db(`UPDATE oos_cases SET status='staged', updated_at=now() WHERE id=$1 AND status='sending'`, [c.id]); } catch (_) {}
    throw e;
  }
}
/* ---- Before an out-of-stock email (or its follow-up) goes out: has the order already been sorted?
 * Someone may have edited the order (item removed/swapped), refunded it, or cancelled it while the ticket sat open. ---- */
async function oosAlreadyHandled(c) {
  let o; try { o = await orderDetail(c.order_number); } catch (e) { return { handled: false, note: `couldn't check Shopify (${e.message})` }; }
  if (!o || o.error || o.note) return { handled: false, note: o && (o.error || o.note) };
  if (o.cancelled_at) return { handled: true, why: `order ${o.name} was cancelled${o.refunded ? ` and $${Number(o.refunded).toFixed(2)} refunded` : ""}` };
  const skus = (Array.isArray(c.items) && c.items.length ? c.items.map((i) => i.sku) : String(c.sku || "").split(",")).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  const lines = skus.map((sku) => { const li = o.items.find((x) => String(x.sku || "").toLowerCase() === sku); return { sku, found: !!li, gone: !li || Number(li.current_quantity) === 0, reduced: li && Number(li.current_quantity) < Number(li.quantity) }; });
  const allGone = lines.length && lines.every((l) => l.gone);
  const refunded = Number(o.refunded || 0);
  if (allGone) return { handled: true, why: `the out-of-stock item${lines.length > 1 ? "s are" : " is"} no longer on order ${o.name} (${o.edited ? "order was edited" : "removed"}${refunded ? `; $${refunded.toFixed(2)} refunded` : ""})` };
  if (refunded >= Number(c.item_value || 0) - 0.01 && refunded > 0) return { handled: true, why: `$${refunded.toFixed(2)} has already been refunded on order ${o.name} (item value $${Number(c.item_value).toFixed(2)})` };
  if (o.edited || refunded > 0 || lines.some((l) => l.gone || l.reduced)) return { handled: false, review: true, why: `order ${o.name} has changed since the case was opened (${[o.edited ? "edited" : null, refunded ? `$${refunded.toFixed(2)} refunded` : null, lines.some((l) => l.gone) ? "some items removed" : null].filter(Boolean).join(", ")}) — not all of the out-of-stock items are resolved` };
  return { handled: false };
}

// Keep a fresh picture of each out-of-stock order (shipped? still on hold? edited? refunded? cancelled?) so the
// Out-of-stock view can show it next to the ticket. Refreshed hourly per case, 15 cases per loop.
async function refreshOosOrderStatus() {
  const { rows } = await db(`SELECT id, order_number FROM oos_cases WHERE created_at > now() - interval '45 days' AND status NOT IN ('dismissed')
                               AND (order_checked_at IS NULL OR order_checked_at < now() - interval '1 hour') ORDER BY order_checked_at ASC NULLS FIRST LIMIT 15`);
  for (const c of rows) {
    try {
      const o = await orderDetail(c.order_number);
      const st = o && o.id ? { fulfillment: o.fulfillment_status, financial: o.financial_status, edited: !!o.edited, cancelled: !!o.cancelled_at, refunded: Number(o.refunded || 0), total: Number(o.total || 0), shipstation: o.shipstation ? (o.shipstation.shipstation_status || (o.shipstation.shipped ? "shipped" : null)) : null, shipped: String(o.fulfillment_status || "").toUpperCase() === "FULFILLED" || !!(o.shipstation && o.shipstation.shipped), tracking: (o.fulfillments || []).flatMap((f) => f.tracking || []).map((t) => t.number)[0] || null } : { error: (o && (o.error || (!o.id && o.note))) || "not found" };
      await db(`UPDATE oos_cases SET order_status=$2, order_checked_at=now() WHERE id=$1`, [c.id, JSON.stringify(st)]);
    } catch (e) { await db(`UPDATE oos_cases SET order_status=$2, order_checked_at=now() WHERE id=$1`, [c.id, JSON.stringify({ error: e.message })]).catch(() => {}); }
  }
}

let oosBusy = false;
async function runOosLoop() {
  if (oosBusy || !pool) return;
  oosBusy = true;
  try {
    try { await db(`UPDATE oos_cases SET status='pending_approval' WHERE status='staging' AND updated_at < now() - interval '10 minutes'`); } catch (_) {}
    const { rows } = await db(`SELECT * FROM oos_cases WHERE status='pending_approval' ORDER BY created_at ASC LIMIT 5`);
    for (const c of rows) {
      const claim = await db(`UPDATE oos_cases SET status='staging', updated_at=now() WHERE id=$1 AND status='pending_approval' RETURNING id`, [c.id]);
      if (!claim.rows.length) continue;
      const pre = await oosAlreadyHandled(c);
      if (pre.handled) {
        await db(`UPDATE oos_cases SET status='already_handled', resolution=$2, updated_at=now() WHERE id=$1`, [c.id, pre.why.slice(0, 300)]);
        await core.audit({ kind: "oos-skipped", detail: `order ${c.order_number}: ${pre.why}`, who: "Emily", target: `case ${c.id}` });
        core.slackPost(`📦✅ *Out-of-stock email NOT sent* — order ${c.order_number}: ${pre.why}. Nothing more to do.`).catch(() => {});
        console.log(`📦❌ OOS case ${c.id}: skipped — ${pre.why}`); continue;
      }
      if (pre.review) {
        await db(`UPDATE oos_cases SET status='needs_review', resolution=$2, updated_at=now() WHERE id=$1`, [c.id, pre.why.slice(0, 300)]);
        core.slackPost(`📦⚠️ *Out-of-stock email held* — ${pre.why}. Check the order and send by hand if still needed (case #${c.id}).`).catch(() => {});
        console.log(`📦❌ OOS case ${c.id}: held for review — ${pre.why}`); continue;
      }
      if (OOS_AUTO_SEND) {
        // Stockroom already reviewed the wording — send it now, tell Slack after the fact.
        try {
          await db(`UPDATE oos_cases SET status='staged', updated_at=now() WHERE id=$1`, [c.id]);
          const r = await oosSendCase(c.id, c.created_by ? `${c.created_by} via Stockroom` : "Stockroom");
          const itemList = Array.isArray(c.items) && c.items.length ? c.items.map((i) => `${i.qty}× ${i.name}`).join(", ") : c.item_name;
          core.slackPost(`📦❌ *Out-of-stock email sent* — order ${c.order_number} · ${c.brand || ""} · ${itemList} · $${money2(c.item_value)} (credit $${money2(c.credit_value)}) → ${c.customer_email}${r.c && r.c.ticket_id ? `` : ``}\n<${PUBLIC_URL}/?ticket=${(r.c && r.c.ticket_id) || ""}|Open ticket> · follows up automatically after ${OOS_FOLLOWUP_HOURS}h if there's no reply`).catch(() => {});
          console.log(`📦❌ OOS case ${c.id}: ${r.note}`);
        } catch (e) {
          console.error(`OOS auto-send failed for case ${c.id}:`, e.message);
          try { await db(`UPDATE oos_cases SET status='pending_approval', updated_at=now() WHERE id=$1 AND status IN ('staged','staging')`, [c.id]); } catch (_) {}
          core.slackPost(`⚠️ Couldn't send the out-of-stock email for order ${c.order_number} (${e.message}) — will retry.`).catch(() => {});
        }
      } else {
        try { await stageOosSend(c); }
        catch (e) { console.error(`OOS stage failed for case ${c.id}:`, e.message); try { await db(`UPDATE oos_cases SET status='pending_approval' WHERE id=$1`, [c.id]); } catch (_) {} }
      }
    }
    await oosFollowUps();
    await refreshOosOrderStatus();
  } catch (e) { if (!/does not exist/.test(e.message)) console.error("OOS loop error:", e.message); }
  finally { oosBusy = false; }
}
// 48 hours of silence after the out-of-stock email → one nudge on the same thread. Only once, only while the
// ticket is still open and the customer hasn't written back since the offer.
async function oosFollowUps() {
  const { rows } = await db(`SELECT c.*, t.status AS ticket_status, t.last_inbound_at, t.customer_name AS t_name
                               FROM oos_cases c JOIN hd_tickets t ON t.id::text = c.ticket_id
                              WHERE c.status='offered' AND c.followup_sent_at IS NULL AND c.ticket_id IS NOT NULL
                                AND COALESCE(c.sent_at, c.updated_at) < now() - ($1 || ' hours')::interval
                                AND (t.last_inbound_at IS NULL OR t.last_inbound_at < COALESCE(c.sent_at, c.updated_at))
                                AND t.status <> 'closed'
                              ORDER BY c.sent_at ASC LIMIT 10`, [String(OOS_FOLLOWUP_HOURS)]);
  for (const c of rows) {
    try {
      const pre = await oosAlreadyHandled(c);
      if (pre.handled || pre.review) {
        await db(`UPDATE oos_cases SET status=$2, resolution=$3, followup_sent_at=now(), updated_at=now() WHERE id=$1`, [c.id, pre.handled ? "resolved" : "needs_review", (pre.why || "").slice(0, 300)]);
        await core.addNote({ ticketId: c.ticket_id, text: `⏰ Follow-up skipped: ${pre.why}.`, who: "Emily" });
        core.slackPost(`📦${pre.handled ? "✅" : "⚠️"} *Out-of-stock follow-up skipped* — ${pre.why} · <${PUBLIC_URL}/?ticket=${c.ticket_id}|Open ticket>`).catch(() => {});
        continue;
      }
      const fn = String(c.customer_name || c.t_name || "").trim().split(/\s+/)[0] || "there";
      const items = Array.isArray(c.items) && c.items.length ? c.items : [{ name: c.item_name, qty: c.qty || 1 }];
      const many = items.length > 1;
      const text = [
        `Hi ${fn},`, ``,
        `Just checking in on my note from a couple of days ago about your order #${c.order_number} — ${many ? `${items.length} items are` : `the ${items[0].name} is`} out of stock, and I don't want it to hold things up for you.`, ``,
        `Whenever you have a second, just reply with the option you'd like:`, ``,
        `1) An equal-value replacement (anything in stock up to $${money2(c.item_value)})`,
        `2) Store credit of $${money2(c.credit_value)} — the full value plus 15% extra`,
        `3) A refund of $${money2(c.item_value)} to your original payment`, ``,
        `If I don't hear back, I'll keep the order on hold so nothing is decided without you. Thanks so much for your patience!`, ``,
        `Warmly,`, `The ${c.brand || "Larkspur Baby"} Team`,
      ].join("\n");
      await core.sendReply({ ticketId: c.ticket_id, text, who: "Emily", via: "oos-followup" });
      await db(`UPDATE oos_cases SET followup_sent_at=now(), updated_at=now() WHERE id=$1`, [c.id]);
      await core.audit({ ticketId: c.ticket_id, kind: "oos-followup", detail: `order ${c.order_number} — no reply in ${OOS_FOLLOWUP_HOURS}h`, who: "Emily", target: `case ${c.id}` });
      await core.addNote({ ticketId: c.ticket_id, text: `⏰ Follow-up sent after ${OOS_FOLLOWUP_HOURS}h without a reply to the out-of-stock email (case #${c.id}).`, who: "Emily" });
      core.slackPost(`⏰ *Out-of-stock follow-up sent* — order ${c.order_number} → ${c.customer_email} (no reply in ${OOS_FOLLOWUP_HOURS}h) · <${PUBLIC_URL}/?ticket=${c.ticket_id}|Open ticket>`).catch(() => {});
      console.log(`📦❌ OOS case ${c.id}: follow-up sent on ticket ${c.ticket_id}`);
    } catch (e) { console.error(`OOS follow-up for case ${c.id}:`, e.message); }
  }
}

/* ======================================================================================================
 *  SLACK — buttons, DMs, mentions
 * ====================================================================================================== */
async function maybeRedraftCommand(text) {
  const m = String(text || "").match(/\b(?:re-?draft|redo|regenerate)\b[^0-9]*#?(\d{4,})\s*[:,\-–]?\s*([\s\S]*)$/i);
  if (!m) return null;
  const id = m[1], guidance = (m[2] || "").trim();
  const t = await loadTicket(id);
  if (!t) return `I can't find ticket ${id} in Buzzin.`;
  await supersedeStale(id, "slack redraft", { all: true });
  const r = await handleTicket(id, { force: true, guidance });
  return r && r.category === "cs" ? `🔁 Redrafted ticket ${id}${guidance ? ` with your notes` : ""} — new card in <#${APPROVALS_CH}>.` : `Looked at ticket ${id} — ${r && (r.skipped || r.category) || "nothing to draft"}.`;
}
const RESTAGE = { buzzin_propose_profile_email_fix: (i) => buzzinProposeProfileEmailFix(i), shopify_propose_email_change: (i) => shopifyProposeEmailChange(i), faq_publish: (i) => require("./faqs").stageFaq(i), shipstation_propose_change: (i) => shipstationProposeChange(i), shopify_propose_replacement: (i) => shopifyProposeReplacement(i),
                  shopify_propose_discount: (i) => shopifyProposeDiscount(i), shopify_propose_store_credit: (i) => shopifyProposeStoreCredit(i),
                  shopify_propose_cancel: (i) => shopifyProposeCancel(i), shopify_propose_refund: (i) => shopifyProposeRefund(i), shopify_propose_order_edit: (i) => shopifyProposeOrderEdit(i), return_propose: (i) => returnPropose(i) };
function wireSlack() {
  app.message(async ({ message, say }) => {
    if (message.subtype || message.bot_id || message.channel_type !== "im") return;
    try { const cmd = await maybeRedraftCommand(message.text); await say({ text: cmd || await respond(message.text || "", keyFor(message.channel, message.thread_ts)), thread_ts: message.thread_ts }); }
    catch (e) { await say(`⚠️ ${e.message}`); }
  });
  app.event("app_mention", async ({ event, say }) => {
    const cleaned = (event.text || "").replace(/<@[^>]+>/g, "").trim();
    try { const cmd = await maybeRedraftCommand(cleaned); await say({ text: cmd || await respond(cleaned, keyFor(event.channel, event.thread_ts || event.ts)), thread_ts: event.thread_ts || event.ts }); }
    catch (e) { await say(`⚠️ ${e.message}`); }
  });
  const who = (body) => (body.user && (body.user.name || body.user.username || body.user.id)) || "slack";
  app.action("approve_send", async ({ ack, body, action, client }) => {
    await ack();
    try { const r = await decide({ ticketId: action.value, action: "approve", who: who(body) }); if (!r.ok) throw new Error(r.error); }
    catch (e) { await client.chat.postMessage({ channel: body.channel.id, thread_ts: body.message.ts, text: `⚠️ ${e.message}` }); }
  });
  app.action("skip", async ({ ack, body, action, client }) => {
    await ack();
    try { const r = await decide({ ticketId: action.value, action: "skip", who: who(body) }); if (!r.ok) throw new Error(r.error); }
    catch (e) { await client.chat.postMessage({ channel: body.channel.id, thread_ts: body.message.ts, text: `⚠️ ${e.message}` }); }
  });
  app.action("edit_send", async ({ ack, body, action, client }) => {
    await ack();
    const d = await latestDraft(action.value);
    if (!d || !d.draft) { await client.chat.postMessage({ channel: body.channel.id, thread_ts: body.message.ts, text: `No draft on ticket ${action.value} — say redraft ${action.value}.` }); return; }
    await client.views.open({ trigger_id: body.trigger_id, view: {
      type: "modal", callback_id: "edit_modal", private_metadata: JSON.stringify({ id: String(action.value) }),
      title: { type: "plain_text", text: "Edit & Send" }, submit: { type: "plain_text", text: "Send" }, close: { type: "plain_text", text: "Cancel" },
      blocks: [{ type: "input", block_id: "b", label: { type: "plain_text", text: "Reply to the customer" }, element: { type: "plain_text_input", multiline: true, action_id: "reply", initial_value: d.draft } }],
    } });
  });
  app.view("edit_modal", async ({ ack, view, client, body }) => {
    await ack();
    const meta = JSON.parse(view.private_metadata);
    try { const r = await decide({ ticketId: meta.id, action: "edit", text: view.state.values.b.reply.value, who: who(body) }); if (!r.ok) throw new Error(r.error); }
    catch (e) { await client.chat.postMessage({ channel: APPROVALS_CH, text: `⚠️ ${e.message}` }); }
  });
  app.action("redraft_input", async ({ ack, body, action, client }) => {
    await ack();
    await client.views.open({ trigger_id: body.trigger_id, view: {
      type: "modal", callback_id: "redraft_modal", private_metadata: JSON.stringify({ id: String(action.value) }),
      title: { type: "plain_text", text: "Redraft with notes" }, submit: { type: "plain_text", text: "Redraft" }, close: { type: "plain_text", text: "Cancel" },
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: `How should Emily change ticket ${action.value}'s reply? She'll rewrite it and post a fresh card.` } },
        { type: "input", block_id: "g", label: { type: "plain_text", text: "Instructions" }, element: { type: "plain_text_input", multiline: true, action_id: "notes", placeholder: { type: "plain_text", text: "e.g. keep it short, lead with store credit" } } },
      ],
    } });
  });
  app.view("redraft_modal", async ({ ack, view, client, body }) => {
    await ack();
    const meta = JSON.parse(view.private_metadata);
    try { await decide({ ticketId: meta.id, action: "redraft", text: (view.state.values.g.notes.value || "").trim(), who: who(body) }); }
    catch (e) { await client.chat.postMessage({ channel: APPROVALS_CH, text: `⚠️ Redraft failed: ${e.message}` }); }
  });
  // out-of-stock cards
  app.action("oos_apply", async ({ ack, body, action, client }) => {
    await ack();
    const ch = body.channel.id, ts = body.message.ts;
    try {
      const { c, note } = await oosSendCase(action.value, who(body));
      await client.chat.update({ channel: ch, ts, text: "Sent", blocks: [{ type: "section", text: { type: "mrkdwn", text: `✅ *Sent* — out-of-stock email, order ${slackEsc(c.order_number)} · by <@${body.user.id}>\n*Subject:* ${slackEsc(c.email_subject || "")}\n>>> ${slackEsc(c.email_text).slice(0, 2300)}` } }] });
      await client.chat.postMessage({ channel: ch, thread_ts: ts, text: `✅ Done: ${note}` });
    } catch (e) { await client.chat.postMessage({ channel: ch, thread_ts: ts, text: `⚠️ Not sent: ${e.message}` }); }
  });
  app.action("oos_dismiss", async ({ ack, body, action, client }) => {
    await ack();
    const ch = body.channel.id, ts = body.message.ts;
    const { rows } = await db(`UPDATE oos_cases SET status='dismissed', updated_at=now() WHERE id=$1 AND status='staged' RETURNING order_number`, [action.value]);
    if (!rows[0]) { const cur = await oosLoad(action.value); await client.chat.postMessage({ channel: ch, thread_ts: ts, text: `Nothing to dismiss — case #${action.value} is ${cur ? cur.status : "missing"}.` }); return; }
    await client.chat.update({ channel: ch, ts, text: "Dismissed", blocks: [{ type: "section", text: { type: "mrkdwn", text: `✖ *Dismissed* — out-of-stock email, order ${slackEsc(rows[0].order_number)} · by <@${body.user.id}>` } }] });
  });
  app.action("oos_edit", async ({ ack, body, action, client }) => {
    await ack();
    const ch = body.channel.id, ts = body.message.ts;
    const c = await oosLoad(action.value);
    if (!c || c.status !== "staged") { await client.chat.postMessage({ channel: ch, thread_ts: ts, text: `Can't edit — case #${action.value} is ${c ? c.status : "missing"}.` }); return; }
    await client.views.open({ trigger_id: body.trigger_id, view: {
      type: "modal", callback_id: "oos_edit_modal", private_metadata: JSON.stringify({ id: String(c.id), ch, ts }),
      title: { type: "plain_text", text: "Edit email" }, submit: { type: "plain_text", text: "Save" }, close: { type: "plain_text", text: "Cancel" },
      blocks: [
        { type: "context", elements: [{ type: "mrkdwn", text: `Order *${slackEsc(c.order_number)}* · to ${slackEsc(c.customer_email || "no email")}. Saving updates the card — you still tap *Apply* to send.` }] },
        { type: "input", block_id: "subj", label: { type: "plain_text", text: "Subject" }, element: { type: "plain_text_input", action_id: "v", max_length: 250, initial_value: String(c.email_subject || "").slice(0, 250) } },
        { type: "input", block_id: "body", label: { type: "plain_text", text: "Email to the customer" }, element: { type: "plain_text_input", action_id: "v", multiline: true, max_length: 3000, initial_value: String(c.email_text || "").slice(0, 3000) } },
      ],
    } });
  });
  app.view("oos_edit_modal", async ({ ack, body, view, client }) => {
    const subject = String(view.state.values.subj.v.value || "").trim(), text = String(view.state.values.body.v.value || "").trim();
    if (!subject || !text) { await ack({ response_action: "errors", errors: { ...(subject ? {} : { subj: "Subject can't be empty" }), ...(text ? {} : { body: "Email can't be empty" }) } }); return; }
    await ack();
    const meta = JSON.parse(view.private_metadata);
    try {
      const { rows } = await db(`UPDATE oos_cases SET email_subject=$2, email_text=$3, updated_at=now() WHERE id=$1 AND status='staged' RETURNING *`, [meta.id, subject, text]);
      if (!rows[0]) { await client.chat.postMessage({ channel: meta.ch, thread_ts: meta.ts, text: `⚠️ Edit not saved — case #${meta.id} moved on.` }); return; }
      await client.chat.update({ channel: meta.ch, ts: meta.ts, text: `Out-of-stock email — order ${rows[0].order_number} (edited)`, blocks: oosCardBlocks(rows[0], `✏️ Edited by <@${body.user.id}>`) });
    } catch (e) { await client.chat.postMessage({ channel: meta.ch, thread_ts: meta.ts, text: `⚠️ Edit failed: ${e.message}` }); }
  });
  app.action("act_apply", async ({ ack, body, action, client }) => {
  await ack();
  const ch = body.channel.id, ts = body.message.ts, who = body.user && body.user.id;
  const p = pendingAct.get(action.value);
  if (!p) {
    // The bot restarted since this was staged. Never guess what the button meant — look the record up,
    // re-run the same proposal (which re-validates stock, shipment status, etc.) and post a fresh card.
    let rec = null;
    try { rec = pool ? (await db(`SELECT * FROM emily_actions WHERE id=$1`, [action.value])).rows[0] : null; } catch (e) {}
    if (rec && rec.status !== "staged") { await client.chat.postMessage({ channel: ch, thread_ts: ts, text: `This card was already ${rec.status}.` }); return; }
    if (rec && RESTAGE[rec.kind]) {
      await markAction(action.value, "expired", { by: who });
      try { await client.chat.update({ channel: ch, ts, text: "Expired", blocks: [{ type: "section", text: { type: "mrkdwn", text: `⏳ *Expired* — ${rec.title}. Emily restarted since this was staged; a fresh card follows.` } }] }); } catch (e) {}
      try { const r = await RESTAGE[rec.kind](rec.input || {}); await client.chat.postMessage({ channel: ch, thread_ts: ts, text: `🔄 Re-checked and re-staged: ${(r && (r.note || r.error)) || rec.title}. Use the new card.` }); }
      catch (e) { await client.chat.postMessage({ channel: ch, thread_ts: ts, text: `⚠️ Couldn't re-stage "${rec.title}": ${e.message}. Ask Emily to redraft the ticket.` }); }
      return;
    }
    await client.chat.postMessage({ channel: ch, thread_ts: ts, text: "That action expired (bot restarted) and I have no record of it. Ask Emily to redraft the ticket to stage it again." });
    return;
  }
  try {
    const r = await p.exec();
    await markAction(action.value, "applied", { by: who, result: (r && r.note) || "ok" });
    // keep the files the action made (return-label PDFs) so they go out on the next reply — same as applying from Buzzin
    if (r && r.files && r.files.length) { try { await db(`UPDATE emily_actions SET files=$2 WHERE id=$1`, [action.value, JSON.stringify(r.files.map((f) => ({ ...f, sent: false })))]); } catch (_) {} }
    await core.audit({ ticketId: p.ticketId, kind: "action-applied", detail: `${p.title} → ${(r && r.note) || "ok"} (from Slack)`, who: `slack:${who}`, target: action.value });
    await client.chat.update({ channel: ch, ts, text: "Applied", blocks: [{ type: "section", text: { type: "mrkdwn", text: `✅ *Applied* — ${p.title}\n${(r && r.note) || p.summary}` } }] });
    await client.chat.postMessage({ channel: ch, thread_ts: ts, text: `✅ Done: ${(r && r.note) || p.title}` });
    pendingAct.delete(action.value);
  } catch (e) {
    await markAction(action.value, "failed", { by: who, result: e.message });
    await client.chat.postMessage({ channel: ch, thread_ts: ts, text: `⚠️ Failed to apply "${p.title}": ${e.message}` });
  }
  });
  app.action("act_dismiss", async ({ ack, body, action, client }) => {
  await ack();
  const p = pendingAct.get(action.value); pendingAct.delete(action.value);
  await markAction(action.value, "dismissed", { by: body.user && body.user.id });
  await client.chat.update({ channel: body.channel.id, ts: body.message.ts, text: "Dismissed", blocks: [{ type: "section", text: { type: "mrkdwn", text: `✖ *Dismissed* — ${(p && p.title) || action.value}` } }] });
  });


  app.event("assistant_thread_started", async ({ event, client }) => {
    try { await client.chat.postMessage({ channel: event.assistant_thread.channel_id, thread_ts: event.assistant_thread.thread_ts, text: `Hi Jose — Emily here. I can look up real orders, stock and tickets. What do you need?` }); } catch (e) {}
  });
}

/* ======================================================================================================
 *  START
 * ====================================================================================================== */
let started = false;
async function start() {
  if (started) return; started = true;
  if (!pool) { console.log("Emily: no database — not starting"); return; }
  await core.seedPolicy("playbook", skill);
  await core.seedPolicy("rules", DEFAULT_RULES);
  await applyPolicyPatches();
  try { await db(`ALTER TABLE emily_drafts ADD COLUMN IF NOT EXISTS slack_ch TEXT`); await db(`ALTER TABLE emily_drafts ADD COLUMN IF NOT EXISTS slack_ts TEXT`); } catch (e) {}
  const bot = process.env.EMILY_SLACK_BOT_TOKEN, appTok = process.env.EMILY_SLACK_APP_TOKEN;
  if (App && bot && appTok) {
    app = new App({ token: bot, appToken: appTok, socketMode: true });
    wireSlack();
    await app.start();
    console.log(`⚡️ Emily connected to Slack (approvals in ${APPROVALS_CH})`);
  } else {
    console.log("Emily: Slack tokens not set — approvals live only in Buzzin");
  }
  core.onInbound((ticketId) => onInboundMessage(ticketId));
  if (DRAFT_ON && anthropic) { sweepFloor().catch(() => {}); setTimeout(sweep, 15000); setInterval(sweep, SWEEP_MS); console.log(`✍️  Emily drafting: on new mail + sweep every ${SWEEP_MS / 60000}m · model ${CLAUDE_MODEL}`); }
  else console.log(`✍️  Emily drafting: OFF (${!anthropic ? "no ANTHROPIC_API_KEY" : "DRAFT_LOOP=off"})`);
  if (STORES.length && pool) { setTimeout(() => refreshOrderCache().catch(() => {}), 20000); setInterval(() => refreshOrderCache().catch(() => {}), 90 * 1000); }
  if (STORES.length && pool) { setTimeout(() => scanStuck().catch(() => {}), 60000); setInterval(() => scanStuck().catch(() => {}), 6 * 3600 * 1000); console.log(`📦⏳ Shipment watch: every 6h (never scanned ${STUCK_DAYS}+ d · not delivered ${UNDELIVERED_DAYS}+ d · orders since ${STUCK_SINCE})`); }
  if (OOS_ON) { setTimeout(runOosLoop, 20000); setInterval(runOosLoop, OOS_INTERVAL); console.log(`📦❌ Out-of-stock hand-off: on (every ${OOS_INTERVAL / 1000}s · ${OOS_AUTO_SEND ? "auto-send" : "Slack approval"} · follow-up after ${OOS_FOLLOWUP_HOURS}h)`); }
  // One-time: retire actions left over from older drafts on tickets that have since been answered.
  if (pool) setTimeout(async () => { try { if (await core.syncGet("supersede_stale_v1")) return;
    const ts = (await db(`SELECT DISTINCT a.ticket_id FROM emily_actions a WHERE a.status='staged' AND a.ticket_id IS NOT NULL`)).rows;
    let n = 0; for (const t of ts) { const d = await latestDraft(t.ticket_id); if (d && d.outcome) n += await supersedeStale(t.ticket_id, "Emily (cleanup)"); }
    await core.syncSet("supersede_stale_v1", "done", {}); console.log(`↪️  Retired ${n} stale staged action(s) from older drafts`); } catch (e) { console.error("stale cleanup:", e.message); } }, 10000);
  console.log(`🧰 Emily tools (${TOOLS.length}): ${TOOLS.map((t) => t.name).join(", ")}`);
  console.log(`🏬 Shopify stores (${STORES.length}): ${STORES.map((s) => s.brand).join(" · ") || "NONE"} · ShipStation: ${shipstationConfigured() ? "keys set" : "off"}`);
}
module.exports = { dropStagedActions: (id, who, reason) => supersedeStale(id, who, { all: true, reason }), ordersList, orderCounts, orderFull, findAnything, stageAction, claimsKit: () => ({ anthropic, model: CLAUDE_MODEL, storeGraphQL, orderDetail, cancelOrder, refundOrder, issueStoreCredit, findCustomer, prepareReplacement, createReplacementOrder, applyAddressChange, ssV2Track, carrierFromNumber, customerHistory }), STORES, storeToken, storeForPrefix, composeEmail, __test: { applyPolicyPatches: () => applyPolicyPatches(), propose: (i) => shopifyProposeDiscount(i), forget: () => pendingAct.clear(), oosAlreadyHandled, editOrder, refreshOrderCache, prepareReplacement, createReplacementOrder }, start, decide, onHumanReply, handleTicket, customerHistory, customerProfile, orderDetail, applyOrderAction, shopifyLookupOrder, listActions, applyAction, dismissAction, fillPlaceholders, setTodo, pendingFiles, markFilesSent, scanStuck, listStuck, stuckCounts, setStuckState, emailStuckCustomer, stuckEmailTemplate, stuckOptions, stuckOffer, verifyWatch, carrierFromNumber };
