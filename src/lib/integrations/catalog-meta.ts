/**
 * Integration node metadata for the client-bundled workflow builder (AF-021).
 *
 * GENERATED — DO NOT EDIT BY HAND. Re-run
 * `scripts/generate-integration-node-meta.cjs` (see its header comment)
 * after any adapter is added, removed, renamed, or gains/loses an
 * operation. The catalog test asserts this file matches the live
 * registry exactly.
 *
 * Client-safe: pure data, no imports. The node descriptions module
 * reads this instead of the SDK barrel, so the server-only transport
 * (`node:dns/promises` via `ssrf.ts`) never enters the client bundle.
 */

export type IntegrationNodeMetaOperation = {
  /** Operation label shown in the palette. */
  name: string
  /** Operation id passed to the executor. */
  value: string
}

export type IntegrationNodeMeta = {
  id: string
  displayName: string
  category: string
  credentialType: string
  operations: IntegrationNodeMetaOperation[]
}

export const INTEGRATION_NODE_META: IntegrationNodeMeta[] = [
  { id: "airtable", displayName: "Airtable", category: "Data & Storage", credentialType: "airtableToken", operations: [{ name: "List Records", value: "listRecords" }, { name: "Get Record", value: "getRecord" }, { name: "Create Record", value: "createRecord" }, { name: "Update Record", value: "updateRecord" }] },
  { id: "algolia", displayName: "Algolia", category: "Data & Storage", credentialType: "algoliaAuth", operations: [{ name: "Search Index", value: "search" }, { name: "Get Object", value: "getObject" }] },
  { id: "anthropic", displayName: "Anthropic", category: "AI", credentialType: "apiKey", operations: [{ name: "Create Message", value: "createMessage" }, { name: "List Models", value: "listModels" }] },
  { id: "asana", displayName: "Asana", category: "Productivity", credentialType: "asanaToken", operations: [{ name: "List Tasks", value: "listTasks" }, { name: "Get Task", value: "getTask" }, { name: "Create Task", value: "createTask" }, { name: "List Projects", value: "listProjects" }] },
  { id: "basecamp", displayName: "Basecamp", category: "Business", credentialType: "basecampAuth", operations: [{ name: "List Projects", value: "listProjects" }, { name: "List To-dos", value: "listTodos" }] },
  { id: "bigquery", displayName: "Google BigQuery", category: "Data & Storage", credentialType: "googleOAuth2", operations: [{ name: "Run Query", value: "query" }, { name: "List Datasets", value: "listDatasets" }] },
  { id: "bitbucket", displayName: "Bitbucket", category: "Developer Tools", credentialType: "apiToken", operations: [{ name: "List Repositories", value: "listRepositories" }, { name: "Get Repository", value: "getRepository" }] },
  { id: "box", displayName: "Box", category: "Productivity", credentialType: "apiToken", operations: [{ name: "List Folder Items", value: "listFolderItems" }, { name: "Get File", value: "getFile" }] },
  { id: "brevo", displayName: "Brevo", category: "Marketing", credentialType: "apiKey", operations: [{ name: "Send Email", value: "sendEmail" }, { name: "List Contacts", value: "listContacts" }] },
  { id: "buffer", displayName: "Buffer", category: "Marketing", credentialType: "oauth2AccessToken", operations: [{ name: "List Profiles", value: "listProfiles" }, { name: "List Pending Updates", value: "listPendingUpdates" }, { name: "Create Update", value: "createUpdate" }] },
  { id: "calendly", displayName: "Calendly", category: "Communication", credentialType: "apiToken", operations: [{ name: "List Scheduled Events", value: "listEvents" }, { name: "Get Current User", value: "getCurrentUser" }] },
  { id: "clickup", displayName: "ClickUp", category: "Productivity", credentialType: "apiToken", operations: [{ name: "List Teams", value: "listTeams" }, { name: "List Tasks", value: "listTasks" }, { name: "Create Task", value: "createTask" }] },
  { id: "clockify", displayName: "Clockify", category: "Business", credentialType: "apiKey", operations: [{ name: "List Workspaces", value: "listWorkspaces" }, { name: "List Projects", value: "listProjects" }, { name: "List Time Entries", value: "listTimeEntries" }] },
  { id: "coinbase", displayName: "Coinbase", category: "Finance", credentialType: "oauth2AccessToken", operations: [{ name: "List Accounts", value: "listAccounts" }, { name: "Get Current User", value: "getCurrentUser" }, { name: "Get Account", value: "getAccount" }] },
  { id: "deepseek", displayName: "DeepSeek", category: "AI", credentialType: "apiKey", operations: [{ name: "List Models", value: "listModels" }, { name: "Create Chat Completion", value: "createChatCompletion" }] },
  { id: "discord", displayName: "Discord", category: "Communication", credentialType: "discordBotToken", operations: [{ name: "Send Message", value: "sendMessage" }, { name: "Get Channel", value: "getChannel" }, { name: "List Guild Channels", value: "listGuildChannels" }, { name: "Get Guild", value: "getGuild" }] },
  { id: "dropbox", displayName: "Dropbox", category: "Productivity", credentialType: "apiToken", operations: [{ name: "List Folder", value: "listFolder" }, { name: "Get Metadata", value: "getMetadata" }] },
  { id: "elasticsearch", displayName: "Elasticsearch", category: "Data & Storage", credentialType: "elasticAuth", operations: [{ name: "Search Index", value: "search" }, { name: "Get Document", value: "getDocument" }] },
  { id: "elevenlabs", displayName: "ElevenLabs", category: "AI", credentialType: "apiKey", operations: [{ name: "List Voices", value: "listVoices" }, { name: "Get Voice", value: "getVoice" }] },
  { id: "eventbrite", displayName: "Eventbrite", category: "Business", credentialType: "apiToken", operations: [{ name: "List Events", value: "listEvents" }, { name: "Get Event", value: "getEvent" }] },
  { id: "facebook", displayName: "Facebook", category: "Social Media", credentialType: "apiToken", operations: [{ name: "List Pages", value: "listAccounts" }, { name: "Create Page Post", value: "createPagePost" }, { name: "List Page Posts", value: "listPagePosts" }] },
  { id: "figma", displayName: "Figma", category: "Developer Tools", credentialType: "apiToken", operations: [{ name: "Get File", value: "getFile" }, { name: "List Comments", value: "listComments" }] },
  { id: "firebase", displayName: "Firebase", category: "Data & Storage", credentialType: "oauth2AccessToken", operations: [{ name: "Get Document", value: "getDocument" }, { name: "List Documents", value: "listDocuments" }] },
  { id: "fitbit", displayName: "Fitbit", category: "Lifestyle", credentialType: "oauth2AccessToken", operations: [{ name: "Get Profile", value: "getProfile" }, { name: "Get Steps", value: "getSteps" }] },
  { id: "formstack", displayName: "Formstack", category: "Business", credentialType: "oauth2AccessToken", operations: [{ name: "List Forms", value: "listForms" }, { name: "Get Form", value: "getForm" }, { name: "List Submissions", value: "listSubmissions" }] },
  { id: "gemini", displayName: "Google Gemini", category: "AI", credentialType: "apiKey", operations: [{ name: "List Models", value: "listModels" }, { name: "Generate Content", value: "generateContent" }] },
  { id: "giphy", displayName: "Giphy", category: "Data & Storage", credentialType: "apiKey", operations: [{ name: "Search GIFs", value: "searchGifs" }, { name: "Get GIF", value: "getGif" }] },
  { id: "github", displayName: "GitHub", category: "Developer Tools", credentialType: "githubToken", operations: [{ name: "List Repositories", value: "listRepos" }, { name: "Get Repository", value: "getRepo" }, { name: "List Issues", value: "listIssues" }, { name: "Create Issue", value: "createIssue" }] },
  { id: "gitlab", displayName: "GitLab", category: "Developer Tools", credentialType: "apiToken", operations: [{ name: "List Projects", value: "listProjects" }, { name: "Get Project", value: "getProject" }, { name: "Create Issue", value: "createIssue" }] },
  { id: "google-calendar", displayName: "Google Calendar", category: "Productivity", credentialType: "googleOAuth2", operations: [{ name: "List Events", value: "listEvents" }, { name: "Create Event", value: "createEvent" }] },
  { id: "google-docs", displayName: "Google Docs", category: "Productivity", credentialType: "googleOAuth2", operations: [{ name: "Create Document", value: "createDocument" }, { name: "Get Document", value: "getDocument" }] },
  { id: "gusto", displayName: "Gusto", category: "Business", credentialType: "apiToken", operations: [{ name: "List Companies", value: "listCompanies" }, { name: "List Employees", value: "listEmployees" }, { name: "Get Employee", value: "getEmployee" }] },
  { id: "hootsuite", displayName: "Hootsuite", category: "Marketing", credentialType: "oauth2AccessToken", operations: [{ name: "List Messages", value: "listMessages" }, { name: "List Social Profiles", value: "listSocialProfiles" }, { name: "Create Message", value: "createMessage" }] },
  { id: "hubspot", displayName: "HubSpot", category: "CRM & Sales", credentialType: "hubspotToken", operations: [{ name: "List Contacts", value: "listContacts" }, { name: "Get Contact", value: "getContact" }, { name: "Create Contact", value: "createContact" }, { name: "List Deals", value: "listDeals" }] },
  { id: "huggingface", displayName: "Hugging Face", category: "AI", credentialType: "apiToken", operations: [{ name: "Run Inference", value: "runInference" }] },
  { id: "imgur", displayName: "Imgur", category: "Data & Storage", credentialType: "apiKey", operations: [{ name: "Get Image", value: "getImage" }, { name: "List Gallery", value: "listGallery" }] },
  { id: "instagram", displayName: "Instagram", category: "Social Media", credentialType: "apiToken", operations: [{ name: "List Media", value: "listMedia" }, { name: "Get Media", value: "getMedia" }] },
  { id: "intercom", displayName: "Intercom", category: "CRM & Sales", credentialType: "apiToken", operations: [{ name: "List Admins", value: "listAdmins" }, { name: "List Contacts", value: "listContacts" }, { name: "Create Message", value: "createMessage" }] },
  { id: "jira", displayName: "Jira", category: "Developer Tools", credentialType: "jiraAuth", operations: [{ name: "Search Issues", value: "searchIssues" }, { name: "Get Issue", value: "getIssue" }, { name: "Create Issue", value: "createIssue" }] },
  { id: "line", displayName: "LINE", category: "Communication", credentialType: "apiToken", operations: [{ name: "Get My Profile", value: "getProfile" }, { name: "Push Message", value: "pushMessage" }] },
  { id: "linear", displayName: "Linear", category: "Developer Tools", credentialType: "apiToken", operations: [{ name: "Run GraphQL Query", value: "runQuery" }] },
  { id: "linkedin", displayName: "LinkedIn", category: "Social Media", credentialType: "oauth2AccessToken", operations: [{ name: "Get My Profile", value: "getMe" }, { name: "Get Organization", value: "getOrganization" }] },
  { id: "mapbox", displayName: "Mapbox", category: "Data & Storage", credentialType: "apiToken", operations: [{ name: "Geocode Place", value: "geocode" }, { name: "List Styles", value: "listStyles" }] },
  { id: "mattermost", displayName: "Mattermost", category: "Communication", credentialType: "selfHostedToken", operations: [{ name: "List Channels", value: "listChannels" }, { name: "Create Post", value: "createPost" }] },
  { id: "medium", displayName: "Medium", category: "Social Media", credentialType: "apiToken", operations: [{ name: "Get My Profile", value: "getMe" }, { name: "List Publications", value: "listPublications" }, { name: "Create Post", value: "createPost" }] },
  { id: "miro", displayName: "Miro", category: "Productivity", credentialType: "apiToken", operations: [{ name: "List Boards", value: "listBoards" }, { name: "Get Board", value: "getBoard" }, { name: "Create Sticky Note", value: "createStickyNote" }] },
  { id: "mistral", displayName: "Mistral AI", category: "AI", credentialType: "apiKey", operations: [{ name: "List Models", value: "listModels" }, { name: "Create Chat Completion", value: "createChatCompletion" }] },
  { id: "n8n", displayName: "n8n", category: "Developer Tools", credentialType: "selfHostedToken", operations: [{ name: "List Workflows", value: "listWorkflows" }, { name: "Get Workflow", value: "getWorkflow" }, { name: "List Executions", value: "listExecutions" }] },
  { id: "nasa", displayName: "NASA", category: "Data & Storage", credentialType: "apiKey", operations: [{ name: "Get Astronomy Picture", value: "getApod" }, { name: "Get Mars Rover Photos", value: "getMarsPhotos" }] },
  { id: "netlify", displayName: "Netlify", category: "Developer Tools", credentialType: "apiToken", operations: [{ name: "List Sites", value: "listSites" }, { name: "List Deploys", value: "listDeploys" }] },
  { id: "notion", displayName: "Notion", category: "Productivity", credentialType: "notionToken", operations: [{ name: "Search", value: "search" }, { name: "Get Page", value: "getPage" }, { name: "Create Page", value: "createPage" }, { name: "Query Database", value: "queryDatabase" }] },
  { id: "onedrive", displayName: "OneDrive", category: "Productivity", credentialType: "oauth2AccessToken", operations: [{ name: "List Root Items", value: "listRootChildren" }, { name: "Get Item", value: "getItem" }] },
  { id: "onenote", displayName: "OneNote", category: "Productivity", credentialType: "oauth2AccessToken", operations: [{ name: "List Notebooks", value: "listNotebooks" }, { name: "List Sections", value: "listSections" }] },
  { id: "openai", displayName: "OpenAI", category: "AI", credentialType: "apiKey", operations: [{ name: "List Models", value: "listModels" }, { name: "Create Chat Completion", value: "createChatCompletion" }] },
  { id: "opsgenie", displayName: "Opsgenie", category: "Business", credentialType: "apiKey", operations: [{ name: "List Alerts", value: "listAlerts" }, { name: "List Users", value: "listUsers" }, { name: "Create Alert", value: "createAlert" }] },
  { id: "outlook", displayName: "Outlook", category: "Communication", credentialType: "oauth2AccessToken", operations: [{ name: "List Messages", value: "listMessages" }, { name: "Send Mail", value: "sendMail" }] },
  { id: "paypal", displayName: "PayPal", category: "Finance", credentialType: "apiToken", operations: [{ name: "Create Order", value: "createOrder" }, { name: "List Invoices", value: "listInvoices" }] },
  { id: "perplexity", displayName: "Perplexity", category: "AI", credentialType: "apiKey", operations: [{ name: "Create Chat Completion", value: "createChatCompletion" }] },
  { id: "pinterest", displayName: "Pinterest", category: "Social Media", credentialType: "oauth2AccessToken", operations: [{ name: "List Pins", value: "listPins" }, { name: "Create Pin", value: "createPin" }, { name: "List Boards", value: "listBoards" }] },
  { id: "posthog", displayName: "PostHog", category: "Marketing", credentialType: "selfHostedToken", operations: [{ name: "List Projects", value: "listProjects" }, { name: "List Events", value: "listEvents" }] },
  { id: "quickbooks", displayName: "QuickBooks", category: "Finance", credentialType: "quickbooksAuth", operations: [{ name: "Query Company", value: "queryCompany" }, { name: "Create Customer", value: "createCustomer" }] },
  { id: "reddit", displayName: "Reddit", category: "Social Media", credentialType: "oauth2AccessToken", operations: [{ name: "Get My Identity", value: "getMe" }, { name: "List New Posts", value: "listSubredditPosts" }, { name: "Submit Post", value: "submitPost" }] },
  { id: "replicate", displayName: "Replicate", category: "AI", credentialType: "apiToken", operations: [{ name: "Create Prediction", value: "createPrediction" }, { name: "Get Prediction", value: "getPrediction" }] },
  { id: "rocketchat", displayName: "Rocket.Chat", category: "Communication", credentialType: "rocketChatAuth", operations: [{ name: "List Channels", value: "listChannels" }, { name: "Send Message", value: "sendMessage" }] },
  { id: "salesforce", displayName: "Salesforce", category: "CRM & Sales", credentialType: "salesforceAuth", operations: [{ name: "Query Records (SOQL)", value: "queryRecords" }, { name: "Create Contact", value: "createContact" }, { name: "Get Account", value: "getAccount" }] },
  { id: "sendgrid", displayName: "SendGrid", category: "Marketing", credentialType: "apiToken", operations: [{ name: "Send Email", value: "sendMail" }, { name: "List Templates", value: "listTemplates" }] },
  { id: "sentry", displayName: "Sentry", category: "Developer Tools", credentialType: "apiToken", operations: [{ name: "List Issues", value: "listIssues" }, { name: "List Projects", value: "listProjects" }] },
  { id: "shopify", displayName: "Shopify", category: "Finance", credentialType: "shopifyAuth", operations: [{ name: "List Products", value: "listProducts" }, { name: "List Orders", value: "listOrders" }, { name: "Create Product", value: "createProduct" }] },
  { id: "sparkpost", displayName: "SparkPost", category: "Marketing", credentialType: "apiToken", operations: [{ name: "List Templates", value: "listTemplates" }, { name: "Send Transmission", value: "sendTransmission" }] },
  { id: "spotify", displayName: "Spotify", category: "Lifestyle", credentialType: "oauth2AccessToken", operations: [{ name: "Get Current User", value: "getCurrentUser" }, { name: "Search", value: "search" }, { name: "List My Playlists", value: "listPlaylists" }] },
  { id: "square", displayName: "Square", category: "Finance", credentialType: "apiToken", operations: [{ name: "Search Orders", value: "searchOrders" }, { name: "List Catalog", value: "listCatalog" }, { name: "Create Order", value: "createOrder" }] },
  { id: "statuspage", displayName: "Statuspage", category: "Business", credentialType: "oauth2AccessToken", operations: [{ name: "List Pages", value: "listPages" }, { name: "List Incidents", value: "listIncidents" }, { name: "List Components", value: "listComponents" }] },
  { id: "strava", displayName: "Strava", category: "Lifestyle", credentialType: "oauth2AccessToken", operations: [{ name: "List Activities", value: "listActivities" }, { name: "Get Activity", value: "getActivity" }] },
  { id: "stripe", displayName: "Stripe", category: "Finance", credentialType: "apiToken", operations: [{ name: "List Charges", value: "listCharges" }, { name: "Create Customer", value: "createCustomer" }, { name: "List Invoices", value: "listInvoices" }] },
  { id: "supabase", displayName: "Supabase", category: "Data & Storage", credentialType: "supabaseAuth", operations: [{ name: "List Rows", value: "listRows" }, { name: "Insert Rows", value: "insertRows" }] },
  { id: "surveymonkey", displayName: "SurveyMonkey", category: "Business", credentialType: "apiToken", operations: [{ name: "List Surveys", value: "listSurveys" }, { name: "List Responses", value: "listResponses" }] },
  { id: "teams", displayName: "Microsoft Teams", category: "Communication", credentialType: "oauth2AccessToken", operations: [{ name: "List Joined Teams", value: "listJoinedTeams" }, { name: "List Channels", value: "listChannels" }] },
  { id: "telegram", displayName: "Telegram", category: "Communication", credentialType: "telegramBotToken", operations: [{ name: "Send Message", value: "sendMessage" }, { name: "Get Bot Info", value: "getMe" }, { name: "Get Updates", value: "getUpdates" }] },
  { id: "ticktick", displayName: "TickTick", category: "Productivity", credentialType: "oauth2AccessToken", operations: [{ name: "List Projects", value: "listProjects" }, { name: "Get Project Data", value: "getProjectData" }, { name: "Get Task", value: "getTask" }] },
  { id: "tiktok", displayName: "TikTok", category: "Social Media", credentialType: "oauth2AccessToken", operations: [{ name: "Get User Info", value: "getUserInfo" }, { name: "List Videos", value: "listVideos" }] },
  { id: "todoist", displayName: "Todoist", category: "Productivity", credentialType: "apiToken", operations: [{ name: "List Tasks", value: "listTasks" }, { name: "Create Task", value: "createTask" }, { name: "Get Task", value: "getTask" }] },
  { id: "trello", displayName: "Trello", category: "Productivity", credentialType: "trelloToken", operations: [{ name: "List Boards", value: "listBoards" }, { name: "Get Board", value: "getBoard" }, { name: "Create Card", value: "createCard" }, { name: "List Cards", value: "listCards" }] },
  { id: "twitch", displayName: "Twitch", category: "Social Media", credentialType: "twitchAuth", operations: [{ name: "List Streams", value: "listStreams" }, { name: "Get Users", value: "getUsers" }, { name: "Send Chat Message", value: "sendChatMessage" }] },
  { id: "typeform", displayName: "Typeform", category: "Productivity", credentialType: "apiToken", operations: [{ name: "List Forms", value: "listForms" }, { name: "List Responses", value: "listResponses" }] },
  { id: "unsplash", displayName: "Unsplash", category: "Data & Storage", credentialType: "apiToken", operations: [{ name: "Search Photos", value: "searchPhotos" }, { name: "Get Photo", value: "getPhoto" }] },
  { id: "vercel", displayName: "Vercel", category: "Developer Tools", credentialType: "apiToken", operations: [{ name: "List Projects", value: "listProjects" }, { name: "List Deployments", value: "listDeployments" }] },
  { id: "vonage", displayName: "Vonage", category: "Marketing", credentialType: "vonageAuth", operations: [{ name: "Send SMS", value: "sendSms" }] },
  { id: "webflow", displayName: "Webflow", category: "Productivity", credentialType: "apiToken", operations: [{ name: "List Sites", value: "listSites" }, { name: "List Collection Items", value: "listCollectionItems" }] },
  { id: "whatsapp", displayName: "WhatsApp Business", category: "Communication", credentialType: "apiToken", operations: [{ name: "Send Text Message", value: "sendTextMessage" }, { name: "Get Business Profile", value: "getBusinessProfile" }] },
  { id: "wise", displayName: "Wise", category: "Finance", credentialType: "apiToken", operations: [{ name: "List Profiles", value: "listProfiles" }, { name: "Create Quote", value: "createQuote" }] },
  { id: "x", displayName: "X (Twitter)", category: "Social Media", credentialType: "apiToken", operations: [{ name: "Get My User", value: "getMe" }, { name: "Post Tweet", value: "createTweet" }, { name: "List User Tweets", value: "listUserTweets" }] },
  { id: "xero", displayName: "Xero", category: "Finance", credentialType: "xeroAuth", operations: [{ name: "List Invoices", value: "listInvoices" }, { name: "List Contacts", value: "listContacts" }] },
  { id: "youtube", displayName: "YouTube", category: "Social Media", credentialType: "googleOAuth2", operations: [{ name: "List My Channels", value: "listMyChannels" }, { name: "Search Videos", value: "searchVideos" }] },
  { id: "zendesk", displayName: "Zendesk", category: "CRM & Sales", credentialType: "zendeskAuth", operations: [{ name: "List Tickets", value: "listTickets" }, { name: "Create Ticket", value: "createTicket" }, { name: "Get Current User", value: "getCurrentUser" }] },
  { id: "zoho", displayName: "Zoho CRM", category: "CRM & Sales", credentialType: "apiToken", operations: [{ name: "List Leads", value: "listLeads" }, { name: "Create Lead", value: "createLead" }, { name: "List Contacts", value: "listContacts" }] },
  { id: "zoom", displayName: "Zoom", category: "Communication", credentialType: "oauth2AccessToken", operations: [{ name: "List Meetings", value: "listMeetings" }, { name: "Create Meeting", value: "createMeeting" }] },
]
