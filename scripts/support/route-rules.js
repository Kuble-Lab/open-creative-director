'use strict';

// Test support (not a test): the protection rule of every route of the app, shared by the tests of the user
// management (scripts/test-user-management.js) and of the teams (scripts/test-teams-api.js). A test fails when a route is
// added, removed or renamed without deciding here how it is protected, so a new route can never be forgotten.
//
// ROUTE_RULES: the rule for the roles admin, internal user and anonymous (the user management as it has been).
// PARTICIPANT_RULES: the decision for participants (people in an active team) and guests (no team, not internal),
// see lib/access.js. Both tables list the same routes.

// Every route of the app with its protection rule. The test fails when a route is added, removed or renamed
// without deciding here how it is protected, so a new route can never be forgotten.
//   public      answers the same for everybody, no data of a person (also without a login)
//   open        any caller of the app; the answer is filtered by what the caller may see, or holds nothing private
//   admin       admins (superadmins included); 403 for everybody else
//   superadmin  superadmins only; 404 for everybody else
//   identified  any identified person (403 for anonymous callers)
//   internal    admins and internal people (403 for participants, guests and anonymous callers); the single local user
//               without user management; agent keys additionally admit enabled active participants
//   session     access rule of the chat: 404 unless usable; 403 if managing / sharing rights are missing
//   workflow    access rule of the workflow (same)
//   folder      the project folder: visible only with an entry the caller may see (404), rename / delete need
//               admin rights or that every entry is the caller's
const ROUTE_RULES = {
  // Public OAuth discovery/grants; authorization requires an eligible confirmed owner.
  'GET /.well-known/oauth-protected-resource': 'public',
  'GET /.well-known/oauth-protected-resource/mcp': 'public',
  'GET /.well-known/oauth-authorization-server': 'public',
  'GET /.well-known/openid-configuration': 'public',
  'OPTIONS /oauth/register': 'public',
  'POST /oauth/register': 'public',
  'OPTIONS /oauth/token': 'public',
  'POST /oauth/token': 'public',
  'OPTIONS /oauth/revoke': 'public',
  'POST /oauth/revoke': 'public',
  'GET /oauth/authorize': 'identified',
  'POST /oauth/authorize': 'identified',
  // Personal Suno connection; anonymous callers receive 401, no shared fallback.
  'GET /api/suno/status': 'identified',
  'POST /api/suno/connect': 'identified',
  'GET /api/suno/oauth/callback': 'identified',
  'DELETE /api/suno/auth': 'identified',
  'GET /api/suno/account': 'identified',
  'GET /api/suno/usage': 'identified',
  'GET /api/suno/library': 'identified',
  // Installation-wide website host; only admins change the connection.
  'GET /api/website-host/status': 'open',
  'POST /api/website-host/connect': 'admin',
  'GET /api/website-host/oauth/callback': 'admin',
  'DELETE /api/website-host/auth': 'admin',

  'GET /refs/:file': 'public', // Seedance needs a public URL; the file name is an unguessable token
  'GET /api/prompt-presets': 'open',
  'POST /api/prompt-presets/custom': 'admin',
  'PUT /api/prompt-presets/custom/:id': 'admin',
  'DELETE /api/prompt-presets/custom/:id': 'admin',
  'GET /api/config': 'open',
  'GET /api/settings': 'admin',
  'PUT /api/settings': 'admin',
  'PUT /api/settings/preferences': 'admin',
  'GET /api/admins': 'admin',
  'POST /api/admins': 'admin',
  'DELETE /api/admins/:email': 'admin',
  'GET /api/me': 'public',
  'GET /api/team': 'identified',
  'GET /api/mcp/policy': 'admin',
  'PUT /api/mcp/policy': 'admin',
  'GET /api/mcp/keys': 'identified',
  'POST /api/mcp/keys': 'identified',
  'PATCH /api/mcp/keys/:id': 'identified',
  'DELETE /api/mcp/keys/:id': 'identified',
  'GET /api/teams/mine': 'identified',
  'GET /api/teams': 'admin',
  'POST /api/teams': 'admin',
  'GET /api/teams/:id': 'admin',
  'PATCH /api/teams/:id': 'admin',
  'DELETE /api/teams/:id': 'admin',
  'POST /api/teams/:id/members': 'admin',
  'PATCH /api/teams/:id/members/:email': 'admin',
  'DELETE /api/teams/:id/members/:email': 'admin',
  'POST /api/teams/:id/login-code': 'admin',
  'DELETE /api/teams/:id/login-code': 'admin',
  'GET /api/users': 'admin',
  'POST /api/users': 'admin',
  'DELETE /api/users/:email': 'admin',
  'GET /api/rendernode/status': 'open',
  // own computers as render nodes (WP46): a person's own computers; somebody else's is 404, an admin removes any
  'GET /api/render-agents': 'identified',
  'POST /api/render-agents/pairing-code': 'identified',
  'PATCH /api/render-agents/:id': 'identified',
  'DELETE /api/render-agents/:id': 'identified',
  'GET /api/rendernodes': 'admin',
  'POST /api/rendernodes': 'admin',
  'PATCH /api/rendernodes/:id': 'admin',
  'DELETE /api/rendernodes/:id': 'admin',
  // render servers in the cloud (WP54): settings with the Hetzner token, status, «delete now»
  'GET /api/cloud-render': 'admin',
  'PUT /api/cloud-render': 'admin',
  'POST /api/cloud-render/delete-servers': 'admin',
  'GET /api/magnific/status': 'admin',
  'POST /api/magnific/oauth/start': 'admin',
  'GET /api/magnific/oauth/callback': 'admin',
  'POST /api/magnific/disconnect': 'admin',
  'GET /api/higgsfield/status': 'admin',
  'POST /api/higgsfield/connect': 'admin',
  'GET /api/higgsfield/oauth/callback': 'admin', // browser callback of the admin's own login
  'DELETE /api/higgsfield/auth': 'admin',
  'GET /api/chatgpt/status': 'admin',
  'POST /api/chatgpt/import': 'admin',
  'POST /api/chatgpt/disconnect': 'admin',
  'GET /api/costs/summary': 'open', // admins: everything; everybody else: only their own costs
  'GET /api/storage': 'identified', // admins may ask for everything; everybody else: the files of their own chats and workflows
  'POST /api/storage/delete': 'identified', // admins: every file; everybody else: only their own
  'POST /api/storage/archive': 'admin', // the archive is one Dropbox for the installation
  'POST /api/storage/restore': 'identified', // back from the archive: everybody who may use the chat or workflow
  'GET /api/storage/archived': 'identified', // is this file in the archive (the note where a picture or video is missing)
  'POST /api/storage/archive/auto': 'admin',
  'POST /api/storage/archive/connect': 'admin',
  'POST /api/storage/archive/connect/finish': 'admin',
  'DELETE /api/storage/archive/connect': 'admin',
  'GET /api/admin/activity': 'superadmin',
  'POST /api/admin/activity/block': 'superadmin',
  'POST /api/admin/activity/unblock': 'superadmin',
  'GET /api/admin/monitoring': 'superadmin',
  'GET /api/admin/monitoring/export': 'superadmin',
  'GET /api/gts/search': 'open',
  // Influencer data and proposals follow owner/edit rights; generation also checks the budget.
  'GET /api/influencers': 'open',
  'POST /api/influencers': 'open',
  'GET /api/influencers/:id': 'open',
  'PATCH /api/influencers/:id': 'open',
  'DELETE /api/influencers/:id': 'open',
  'POST /api/influencers/:id/duplicate': 'open',
  'POST /api/influencers/:id/images': 'open',
  'DELETE /api/influencers/:id/images/:filename': 'open',
  'GET /api/influencers/:id/assets/:filename': 'open',
  'GET /api/influencers/:id/site': 'open',
  'PATCH /api/influencers/:id/site': 'open',
  'GET /api/influencers/:id/site/slug': 'open',
  'POST /api/influencers/:id/site/items': 'open',
  'DELETE /api/influencers/:id/site/items/:itemId': 'open',
  'GET /api/influencers/:id/site/preview': 'open',
  'GET /api/influencers/:id/site/preview/*': 'open',
  'POST /api/influencers/:id/site/publish': 'open',
  'GET /api/influencers/:id/sheet': 'open',
  'POST /api/influencers/:id/sheet': 'open',
  'GET /api/influencers/:id/sheet/proposals/:file': 'open',
  'POST /api/influencers/:id/sheet/proposals/:file/accept': 'open',
  'DELETE /api/influencers/:id/sheet/proposals/:file': 'open',
  // Own HUD styles (lib/hud-styles.js): visibility and editing as for brandings (owner, admins, shared ones read-only);
  // from-briefing needs brain models, a cost approval (maxUsd) and the budget of the caller.
  'GET /api/hud-styles': 'open',
  'POST /api/hud-styles': 'open',
  'POST /api/hud-styles/preview': 'open',
  'POST /api/hud-styles/from-branding': 'open',
  'POST /api/hud-styles/briefing/estimate': 'open',
  'POST /api/hud-styles/from-briefing': 'open',
  'GET /api/hud-styles/:id': 'open',
  'PATCH /api/hud-styles/:id': 'open',
  'DELETE /api/hud-styles/:id': 'open',
  'POST /api/hud-styles/:id/duplicate': 'open',
  'POST /api/hud-styles/:id/assets': 'open',
  'GET /api/hud-styles/:id/assets/:file': 'open',
  'DELETE /api/hud-styles/:id/assets/:file': 'open',
  'GET /api/brandings': 'open',
  'POST /api/brandings/import': 'identified', // an admin's import is shared, everybody else's is their own
  'GET /api/roles': 'open',
  'GET /api/roles/default': 'open',
  'POST /api/roles': 'admin',
  'PUT /api/roles/:id': 'admin',
  'DELETE /api/roles/:id': 'admin',
  'POST /api/roles/generate': 'admin',
  'GET /api/brandings/:id/export': 'open',
  'GET /api/brandings/:id/assets/:filename': 'open',
  'GET /api/brandings/:id': 'open',
  'PATCH /api/brandings/:id': 'open', // the speaker voice (WP38f): admins and the owner of the branding
  'DELETE /api/brandings/:id': 'open', // admins and the owner of the branding
  'POST /api/brandings/:id/fonts': 'open', // font upload: admins and the owner of the branding
  'DELETE /api/brandings/:id/fonts/:filename': 'open', // admins and the owner of the branding
  'GET /api/folders': 'folder',
  'POST /api/folders': 'open', // an empty project holds nothing private
  'PATCH /api/folders/:name': 'folder',
  'DELETE /api/folders/:name': 'folder',
  'GET /api/folders/:name/cast': 'folder',
  'DELETE /api/cast/:id': 'admin',
  'GET /api/folders/:name/profile': 'folder',
  'PUT /api/folders/:name/profile': 'admin',
  'POST /api/folders/:name/profile/context-files': 'admin',
  'DELETE /api/folders/:name/profile/context-files/:fileId': 'admin',
  'DELETE /api/folders/:name/profile/memory/:id': 'admin',
  'GET /api/sessions': 'session', // filtered list
  'GET /api/sessions/team-groups': 'admin', // WP22: the groups of the team view
  'POST /api/sessions': 'session', // creates a private chat
  'PATCH /api/sessions/:id': 'session',
  'PATCH /api/sessions/:id/share': 'session',
  'GET /api/sessions/:id': 'session',
  'GET /api/sessions/:id/jobs': 'session',
  'GET /api/sessions/:id/context': 'session',
  'POST /api/sessions/:id/context': 'session',
  'DELETE /api/sessions/:id/context/:brainId': 'session',
  'POST /api/sessions/:id/context-files': 'session',
  'DELETE /api/sessions/:id/context-files/:fileId': 'session',
  'DELETE /api/sessions/:id': 'session',
  'POST /api/sessions/:id/message': 'session',
  'POST /api/sessions/:id/video-model-requests/:requestId': 'session', // the click on a model of the picker card
  'POST /api/sessions/:id/video-model-requests/:requestId/cancel': 'session',
  'GET /api/sessions/:id/workflow-runs/:requestId': 'session', // the state of a workflow card of the Director
  'POST /api/sessions/:id/workflow-runs/:requestId': 'session', // the click on "Start" of that card
  'POST /api/sessions/:id/workflow-runs/:requestId/cancel': 'session',
  'POST /api/sessions/:id/workflow-edits/:editId/undo': 'session',
  'DELETE /api/sessions/:id/video-model-preference': 'session',
  'GET /api/nodes/composer/fonts/:dir/:file': 'open', // the bundled fonts of the Composer (open licence, whitelist)
  'GET /api/nodes/registry': 'public',
  'GET /api/nodes/options/:source': 'open',
  'GET /api/nodes/higgsfield-models/:modelId': 'open',
  'GET /api/elevenlabs/voices/:voiceId/preview': 'open', // the free sample of a voice the caller may use
  'GET /api/elevenlabs/voices/:voiceId/sample': 'open', // what a made sample costs
  'POST /api/elevenlabs/voices/:voiceId/sample': 'open', // makes it once (budget and booking like any speech)
  'GET /api/workflow-templates': 'public',
  'GET /api/workflow-templates/:id': 'open', // the document of one template
  'GET /api/workflows': 'workflow', // filtered list
  'POST /api/workflows': 'workflow', // creates a private workflow
  'POST /api/workflows/import': 'workflow',
  'POST /api/workflows/import-zip': 'workflow',
  'GET /api/workflows/:id': 'workflow',
  'PUT /api/workflows/:id': 'workflow',
  'GET /api/workflows/:id/timeline': 'workflow',
  'GET /api/workflows/:id/timeline/:nodeId': 'workflow',
  'PUT /api/workflows/:id/timeline/:nodeId/review': 'workflow',
  'POST /api/workflows/:id/timeline/:nodeId/clips/:key/feedback': 'workflow',
  'POST /api/workflows/:id/timeline/:nodeId/video-review/feedback': 'workflow',
  'GET /api/workflows/:id/composer/:nodeId/split-info': 'workflow',
  'POST /api/workflows/:id/composer/:nodeId/split': 'workflow',
  'GET /api/workflows/:id/composer/:nodeId/text-info': 'workflow',
  'POST /api/workflows/:id/composer/:nodeId/text-to-layers': 'workflow',
  'PATCH /api/workflows/:id': 'workflow',
  'DELETE /api/workflows/:id': 'workflow',
  'POST /api/workflows/:id/duplicate': 'workflow',
  'GET /api/workflows/:id/export': 'workflow',
  'GET /api/workflows/:id/export-info': 'workflow',
  'GET /api/workflows/:id/export.zip': 'workflow',
  'PATCH /api/workflows/:id/share': 'workflow',
  'POST /api/workflows/:id/uploads': 'workflow',
  'POST /api/workflows/:id/import-asset': 'workflow',
  'GET /api/workflows/:id/assets': 'workflow',
  'GET /api/workflows/:id/send-to-chat/plan': 'workflow',
  'POST /api/workflows/:id/send-to-chat': 'workflow',
  'POST /api/workflows/:id/runs/plan': 'workflow',
  'POST /api/workflows/:id/runs': 'workflow',
  'POST /api/workflows/:id/assistant/live': 'workflow',
  'POST /api/workflows/:id/assistant': 'workflow',
  'POST /api/workflows/:id/assistant/actions/:actionId': 'workflow', // the click that confirms an action the assistant prepared
  'DELETE /api/workflows/:id/assistant/actions/:actionId': 'workflow',
  'GET /api/workflows/:id/runs': 'workflow',
  'GET /api/workflows/:id/costs': 'workflow',
  'GET /api/workflows/:id/outputs.zip': 'workflow',
  'GET /api/workflows/:id/runs/:runId': 'workflow',
  'POST /api/workflows/:id/runs/:runId/cancel': 'workflow',
  'POST /api/workflows/:id/nodes/:nodeId/card-preview': 'workflow',
  'POST /api/workflows/:id/runs/:runId/resume': 'workflow', // a run that waits at its spending limit, with a new limit
  'PATCH /api/workflows/:id/results/:nodeId': 'workflow',
  'DELETE /api/workflows/:id/results/:nodeId': 'workflow',
  'DELETE /api/workflows/:id/results/:nodeId/entries/:entryId': 'workflow',
  'GET /api/workflows/:id/events': 'workflow',
  'GET *': 'public' // the single page app shell
};

// What participants and guests get on each route (the same decision for both unless GUEST_DIFFERENCES says otherwise).
//   same        the rule of ROUTE_RULES applies as it is (resources of the caller: chats, workflows and projects by the
//               access rules for participants; existing data without an owner is invisible for them)
//   admin       403, admins only
//   superadmin  404
//   public      answers as for everybody, no internal data
//   filtered    200 with the internal part removed (details are tested one by one)
//   empty       200 with an empty collection
//   notfound    404, the resource does not exist for them
//   forbidden   403 with the code FORBIDDEN_FOR_ROLE (internal resource, Higgsfield ...)
//   own         only their own data
const PARTICIPANT_RULES = {
  'GET /.well-known/oauth-protected-resource': 'public',
  'GET /.well-known/oauth-protected-resource/mcp': 'public',
  'GET /.well-known/oauth-authorization-server': 'public',
  'GET /.well-known/openid-configuration': 'public',
  'OPTIONS /oauth/register': 'public',
  'POST /oauth/register': 'public',
  'OPTIONS /oauth/token': 'public',
  'POST /oauth/token': 'public',
  'OPTIONS /oauth/revoke': 'public',
  'POST /oauth/revoke': 'public',
  'GET /oauth/authorize': 'own', // enabled policy and active team; guests are refused
  'POST /oauth/authorize': 'own',
  // Personal Suno connection; anonymous callers receive 401, no shared fallback.
  'GET /api/suno/status': 'own',
  'POST /api/suno/connect': 'own',
  'GET /api/suno/oauth/callback': 'own',
  'DELETE /api/suno/auth': 'own',
  'GET /api/suno/account': 'own',
  'GET /api/suno/usage': 'own',
  'GET /api/suno/library': 'own',
  // Installation-wide website host; only admins change the connection.
  'GET /api/website-host/status': 'filtered',
  'POST /api/website-host/connect': 'admin',
  'GET /api/website-host/oauth/callback': 'admin',
  'DELETE /api/website-host/auth': 'admin',

  'GET /refs/:file': 'public',
  'GET /api/prompt-presets': 'filtered', // no custom (team) templates
  'POST /api/prompt-presets/custom': 'admin',
  'PUT /api/prompt-presets/custom/:id': 'admin',
  'DELETE /api/prompt-presets/custom/:id': 'admin',
  'GET /api/config': 'filtered', // no ChatGPT subscription models, no GTS
  'GET /api/settings': 'admin',
  'PUT /api/settings': 'admin',
  'PUT /api/settings/preferences': 'admin',
  'GET /api/admins': 'admin',
  'POST /api/admins': 'admin',
  'DELETE /api/admins/:email': 'admin',
  'GET /api/me': 'filtered', // adds participant, teams and budget
  'GET /api/team': 'filtered', // the members of their own teams
  'GET /api/mcp/policy': 'admin',
  'PUT /api/mcp/policy': 'admin',
  'GET /api/mcp/keys': 'filtered', // active participants only; guests are forbidden
  'POST /api/mcp/keys': 'filtered',
  'PATCH /api/mcp/keys/:id': 'filtered',
  'DELETE /api/mcp/keys/:id': 'filtered',
  'GET /api/teams/mine': 'own',
  'GET /api/teams': 'admin',
  'POST /api/teams': 'admin',
  'GET /api/teams/:id': 'admin',
  'PATCH /api/teams/:id': 'admin',
  'DELETE /api/teams/:id': 'admin',
  'POST /api/teams/:id/members': 'admin',
  'PATCH /api/teams/:id/members/:email': 'admin',
  'DELETE /api/teams/:id/members/:email': 'admin',
  'POST /api/teams/:id/login-code': 'admin',
  'DELETE /api/teams/:id/login-code': 'admin',
  'GET /api/users': 'admin',
  'POST /api/users': 'admin',
  'DELETE /api/users/:email': 'admin',
  'GET /api/rendernode/status': 'filtered', // totals without the names of the render nodes
  'GET /api/render-agents': 'own', // everybody may connect a computer of their own and sees only those
  'POST /api/render-agents/pairing-code': 'own',
  'PATCH /api/render-agents/:id': 'own',
  'DELETE /api/render-agents/:id': 'own',
  'GET /api/rendernodes': 'admin',
  'POST /api/rendernodes': 'admin',
  'PATCH /api/rendernodes/:id': 'admin',
  'DELETE /api/rendernodes/:id': 'admin',
  // render servers in the cloud (WP54): settings with the Hetzner token, status, «delete now»
  'GET /api/cloud-render': 'admin',
  'PUT /api/cloud-render': 'admin',
  'POST /api/cloud-render/delete-servers': 'admin',
  'GET /api/magnific/status': 'admin',
  'POST /api/magnific/oauth/start': 'admin',
  'GET /api/magnific/oauth/callback': 'admin',
  'POST /api/magnific/disconnect': 'admin',
  'GET /api/higgsfield/status': 'admin',
  'POST /api/higgsfield/connect': 'admin',
  'GET /api/higgsfield/oauth/callback': 'admin',
  'DELETE /api/higgsfield/auth': 'admin',
  'GET /api/chatgpt/status': 'admin',
  'POST /api/chatgpt/import': 'admin',
  'POST /api/chatgpt/disconnect': 'admin',
  'GET /api/costs/summary': 'own',
  'GET /api/storage': 'own',
  'POST /api/storage/delete': 'own',
  'POST /api/storage/archive': 'admin',
  'POST /api/storage/restore': 'own',
  'GET /api/storage/archived': 'own',
  'POST /api/storage/archive/auto': 'admin',
  'POST /api/storage/archive/connect': 'admin',
  'POST /api/storage/archive/connect/finish': 'admin',
  'DELETE /api/storage/archive/connect': 'admin',
  'GET /api/admin/activity': 'superadmin',
  'POST /api/admin/activity/block': 'superadmin',
  'POST /api/admin/activity/unblock': 'superadmin',
  'GET /api/admin/monitoring': 'superadmin',
  'GET /api/admin/monitoring/export': 'superadmin',
  'GET /api/gts/search': 'forbidden',
  // Influencer data and proposals follow owner/edit rights; generation also checks the budget.
  'GET /api/influencers': 'own',
  'POST /api/influencers': 'own',
  'GET /api/influencers/:id': 'own',
  'PATCH /api/influencers/:id': 'own',
  'DELETE /api/influencers/:id': 'own',
  'POST /api/influencers/:id/duplicate': 'own',
  'POST /api/influencers/:id/images': 'own',
  'DELETE /api/influencers/:id/images/:filename': 'own',
  'GET /api/influencers/:id/assets/:filename': 'own',
  'GET /api/influencers/:id/site': 'own',
  'PATCH /api/influencers/:id/site': 'own',
  'GET /api/influencers/:id/site/slug': 'own',
  'POST /api/influencers/:id/site/items': 'own',
  'DELETE /api/influencers/:id/site/items/:itemId': 'own',
  'GET /api/influencers/:id/site/preview': 'own',
  'GET /api/influencers/:id/site/preview/*': 'own',
  'POST /api/influencers/:id/site/publish': 'own',
  'GET /api/influencers/:id/sheet': 'own',
  'POST /api/influencers/:id/sheet': 'own',
  'GET /api/influencers/:id/sheet/proposals/:file': 'own',
  'POST /api/influencers/:id/sheet/proposals/:file/accept': 'own',
  'DELETE /api/influencers/:id/sheet/proposals/:file': 'own',
  // own HUD styles: participants and guests see and change only their own (brandings.visibleTo / editableBy)
  'GET /api/hud-styles': 'own',
  'POST /api/hud-styles': 'own',
  'POST /api/hud-styles/preview': 'own',
  'POST /api/hud-styles/from-branding': 'own',
  'POST /api/hud-styles/briefing/estimate': 'own',
  'POST /api/hud-styles/from-briefing': 'own',
  'GET /api/hud-styles/:id': 'own',
  'PATCH /api/hud-styles/:id': 'own',
  'DELETE /api/hud-styles/:id': 'own',
  'POST /api/hud-styles/:id/duplicate': 'own',
  'POST /api/hud-styles/:id/assets': 'own',
  'GET /api/hud-styles/:id/assets/:file': 'own',
  'DELETE /api/hud-styles/:id/assets/:file': 'own',
  'GET /api/brandings': 'own',
  'POST /api/brandings/import': 'own',
  'GET /api/roles': 'empty', // only the standard role (GET /api/roles/default)
  'GET /api/roles/default': 'public',
  'POST /api/roles': 'admin',
  'PUT /api/roles/:id': 'admin',
  'DELETE /api/roles/:id': 'admin',
  'POST /api/roles/generate': 'admin',
  'GET /api/brandings/:id/export': 'own',
  'GET /api/brandings/:id/assets/:filename': 'own',
  'GET /api/brandings/:id': 'own',
  'PATCH /api/brandings/:id': 'own',
  'DELETE /api/brandings/:id': 'own',
  'POST /api/brandings/:id/fonts': 'own',
  'DELETE /api/brandings/:id/fonts/:filename': 'own',
  'GET /api/folders': 'own', // projects they created or that hold something shared with them
  'POST /api/folders': 'own',
  'PATCH /api/folders/:name': 'own',
  'DELETE /api/folders/:name': 'own',
  'GET /api/folders/:name/cast': 'own', // the cast of a project they created
  'DELETE /api/cast/:id': 'admin',
  'GET /api/folders/:name/profile': 'filtered', // production profile only for a project they created
  'PUT /api/folders/:name/profile': 'admin',
  'POST /api/folders/:name/profile/context-files': 'admin',
  'DELETE /api/folders/:name/profile/context-files/:fileId': 'admin',
  'DELETE /api/folders/:name/profile/memory/:id': 'admin',
  'GET /api/sessions': 'same', // ?team= is for admins (403 for everybody else)
  'GET /api/sessions/team-groups': 'admin',
  'POST /api/sessions': 'same',
  'PATCH /api/sessions/:id': 'same',
  'PATCH /api/sessions/:id/share': 'same',
  'GET /api/sessions/:id': 'same',
  'GET /api/sessions/:id/jobs': 'same',
  'GET /api/sessions/:id/context': 'filtered', // no GTS titles
  'POST /api/sessions/:id/context': 'forbidden',
  'DELETE /api/sessions/:id/context/:brainId': 'same',
  'POST /api/sessions/:id/context-files': 'same',
  'DELETE /api/sessions/:id/context-files/:fileId': 'same',
  'DELETE /api/sessions/:id': 'same',
  'POST /api/sessions/:id/message': 'same', // plus the budget (402) and no ChatGPT models (403)
  'POST /api/sessions/:id/video-model-requests/:requestId': 'same', // plus the budget (402): an option over what is left is refused
  'POST /api/sessions/:id/video-model-requests/:requestId/cancel': 'same',
  'GET /api/sessions/:id/workflow-runs/:requestId': 'same',
  'POST /api/sessions/:id/workflow-runs/:requestId': 'same', // plus the budget (402) and the rules for Higgsfield: the run service decides
  'POST /api/sessions/:id/workflow-runs/:requestId/cancel': 'same',
  'POST /api/sessions/:id/workflow-edits/:editId/undo': 'same',
  'DELETE /api/sessions/:id/video-model-preference': 'same',
  'GET /api/nodes/composer/fonts/:dir/:file': 'same', // the bundled fonts of the Composer, the same for everybody
  'GET /api/nodes/registry': 'filtered', // Higgsfield nodes marked as not available
  'GET /api/nodes/options/:source': 'filtered', // Higgsfield sources 403, models without ChatGPT, library voices only
  'GET /api/nodes/higgsfield-models/:modelId': 'forbidden',
  'GET /api/elevenlabs/voices/:voiceId/preview': 'filtered', // library voices only; a cloned voice answers 404
  'GET /api/elevenlabs/voices/:voiceId/sample': 'filtered',
  'POST /api/elevenlabs/voices/:voiceId/sample': 'filtered', // plus the budget (402)
  'GET /api/workflow-templates': 'filtered', // no template with Higgsfield nodes
  'GET /api/workflow-templates/:id': 'filtered', // 403 for such a template
  'GET /api/workflows': 'same',
  'POST /api/workflows': 'same',
  'POST /api/workflows/import': 'same',
  'POST /api/workflows/import-zip': 'same',
  'GET /api/workflows/:id': 'same',
  'PUT /api/workflows/:id': 'same',
  'GET /api/workflows/:id/timeline': 'same',
  'GET /api/workflows/:id/timeline/:nodeId': 'same',
  'PUT /api/workflows/:id/timeline/:nodeId/review': 'same',
  'POST /api/workflows/:id/timeline/:nodeId/clips/:key/feedback': 'same', // plus the budget (402) for the prompt rewrite
  'POST /api/workflows/:id/timeline/:nodeId/video-review/feedback': 'same', // plus the budget (402) for the prompt rewrite
  'GET /api/workflows/:id/composer/:nodeId/split-info': 'same',
  'POST /api/workflows/:id/composer/:nodeId/split': 'same', // plus the budget (402), maxUsd as approval and the role rules of image.layers
  'GET /api/workflows/:id/composer/:nodeId/text-info': 'same',
  'POST /api/workflows/:id/composer/:nodeId/text-to-layers': 'same', // plus the budget (402), maxUsd as approval and the role rules of image.edit
  'PATCH /api/workflows/:id': 'same',
  'DELETE /api/workflows/:id': 'same',
  'POST /api/workflows/:id/duplicate': 'same',
  'GET /api/workflows/:id/export': 'same',
  'GET /api/workflows/:id/export-info': 'same',
  'GET /api/workflows/:id/export.zip': 'same',
  'PATCH /api/workflows/:id/share': 'same',
  'POST /api/workflows/:id/uploads': 'same',
  'POST /api/workflows/:id/import-asset': 'same',
  'GET /api/workflows/:id/assets': 'same',
  'GET /api/workflows/:id/send-to-chat/plan': 'same',
  'POST /api/workflows/:id/send-to-chat': 'same',
  'POST /api/workflows/:id/runs/plan': 'same', // plus the budget and the blocked nodes in the plan
  'POST /api/workflows/:id/runs': 'same', // plus the budget (402) and no Higgsfield nodes (403)
  'POST /api/workflows/:id/assistant/live': 'forbidden',
  'POST /api/workflows/:id/assistant': 'same', // plus the budget (402), their model list, no Higgsfield nodes in the catalogue
  'POST /api/workflows/:id/assistant/actions/:actionId': 'same', // bound to the person who asked and to the workflow
  'DELETE /api/workflows/:id/assistant/actions/:actionId': 'same',
  'GET /api/workflows/:id/runs': 'same',
  'GET /api/workflows/:id/costs': 'same',
  'GET /api/workflows/:id/outputs.zip': 'same',
  'GET /api/workflows/:id/runs/:runId': 'same',
  'POST /api/workflows/:id/runs/:runId/cancel': 'same',
  'POST /api/workflows/:id/nodes/:nodeId/card-preview': 'same',
  'POST /api/workflows/:id/runs/:runId/resume': 'same',
  'PATCH /api/workflows/:id/results/:nodeId': 'same',
  'DELETE /api/workflows/:id/results/:nodeId': 'same',
  'DELETE /api/workflows/:id/results/:nodeId/entries/:entryId': 'same',
  'GET /api/workflows/:id/events': 'same',
  'GET *': 'public'
};

const PARTICIPANT_RULE_NAMES = ['same', 'admin', 'superadmin', 'public', 'filtered', 'empty', 'notfound', 'forbidden', 'own'];

module.exports = { ROUTE_RULES, PARTICIPANT_RULES, PARTICIPANT_RULE_NAMES };
