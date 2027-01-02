import {
  createSocialPost,
  editSocialPost,
  deleteSocialPost,
  getSocialPosts,
  getSocialPost,
  getSocialLikers,
} from './social-posts'
import { repostSocialPost, setSocialThreadSubscription } from './social-sharing'
import { createPublicChatMessage } from 'api/create-public-chat-message'
import { createuser } from 'api/create-user'
import { getActiveUserManaStats } from 'api/get-active-user-mana-stats'
import { getBalanceChanges } from 'api/get-balance-changes'
import { getBestComments } from 'api/get-best-comments'
import { getBoostAnalytics } from 'api/get-boost-analytics'
import { getBoostHistory } from 'api/get-boost-history'
import { getBrowsePersonalization } from 'api/get-browse-personalization'
import { getFeed } from 'api/get-feed'
import { getInterestingGroupsFromViews } from 'api/get-interesting-groups-from-views'
import { getManaSummaryStats } from 'api/get-mana-summary-stats'
import { getNotifications } from 'api/get-notifications'
import {
  getChannelMemberships,
  getChannelMessages,
  getLastSeenChannelTime,
  setChannelLastSeenTime,
} from 'api/get-private-messages'
import { getSeenMarketIds } from 'api/get-seen-market-ids'
import { getTopMarketsYesterday } from 'api/get-top-markets-yesterday'
import { getGroupsWithTopContracts } from 'api/get-topics-with-markets'
import { getTotalLoanAmount } from 'api/get-total-loan-amount'
import { getTxnSummaryStats } from 'api/get-txn-summary-stats'
import { getUnifiedFeed } from 'api/get-unified-feed'
import { getUniqueBetGroupCount } from 'api/get-unique-bet-groups'
import { getUserLimitOrdersWithContracts } from 'api/get-user-limit-orders-with-contracts'
import { completeCashoutSession } from 'api/gidx/complete-cashout-session'
import { completeCheckoutSession } from 'api/gidx/complete-checkout-session'
import { getCheckoutSession } from 'api/gidx/get-checkout-session'
import { getMonitorStatus } from 'api/gidx/get-monitor-status'
import { getVerificationDocuments } from 'api/gidx/get-verification-documents'
import { getVerificationStatus } from 'api/gidx/get-verification-status'
import { register } from 'api/gidx/register'
import { uploadDocument } from 'api/gidx/upload-document'
import { createIdenfySession } from 'api/idenfy/create-session'
import { getIdenfyStatus } from 'api/idenfy/get-status'
import { getIdenfyStats } from './get-idenfy-stats'
import { getSurfaceFunnels } from './get-surface-funnels'
import { getMarkets } from 'api/markets'
import { multiSell } from 'api/multi-sell'
import { placeMultiBet } from 'api/place-multi-bet'
import { post } from 'api/post'
import { recordCommentView } from 'api/record-comment-view'
import { recordContractInteraction } from 'api/record-contract-interaction'
import { recordContractView } from 'api/record-contract-view'
import { repayLoan } from 'api/repay-loan'
import { requestLoan } from 'api/request-loan'
import { requestOTP } from 'api/request-phone-otp'
import { searchContractPositions } from 'api/search-contract-positions'
import { updateMarket } from 'api/update-market'
import { verifyPhoneNumber } from 'api/verify-phone-number'
import { type APIPath } from 'common/api/schema'
import { addBounty } from './add-bounty'
import { addLiquidity } from './add-liquidity'
import { addOrRemoveTopicFromContract } from './add-topic-to-market'
import { addOrRemoveTopicFromTopic } from './add-topic-to-topic'
import { awardBounty } from './award-bounty'
import { banuser } from './ban-user'
import { setbotstatus } from './set-bot-status'
import { blockGroup, unblockGroup } from './block-group'
import { blockMarket, unblockMarket } from './block-market'
import { blockUser, unblockUser } from './block-user'
import { cancelBet } from './cancel-bet'
import { castpollvote } from './cast-poll-vote'
import { checkPollSuggestion } from './check-poll-suggestion'
import { checkSportsEvent } from './check-sports-event'
import { claimFreeLoan } from './claim-free-loan'
import { closeMarket } from './close-market'
import { convertCashToMana } from './convert-cash-to-mana'
import { convertSpiceToMana } from './convert-sp-to-mana'
import { createAnswerCPMM } from './create-answer-cpmm'
import { createComment } from './create-comment'
import { createManalink } from './create-manalink'
import { createMarket } from './create-market'
import { createPerp } from './create-perp'
import { internalPerpOrderEffects } from './internal-perp-order-effects'
import { getPerpOrder } from './get-perp-order'
import { placePerpTrade } from './place-perp-trade'
import { closePerpPosition } from './close-perp-position'
import { updatePerpConfig } from './update-perp-config'
import { addPerpSubsidy } from './add-perp-subsidy'
import { getMnxDashboard } from './get-mnx-dashboard'
import {
  getModelClassifications,
  setModelClassification,
} from './model-classifications'
import {
  getOpenRouterLabClassifications,
  setOpenRouterLabClassification,
} from './openrouter-lab-classifications'
import { getOraclePrice, getOraclePriceSeries } from './get-oracle-price'
import { getKnownOracleFeeds } from './get-known-oracle-feeds'
import { internalWriteOraclePrice } from './internal-write-oracle-price'
import { getPerpPositions } from './get-perp-positions'
import { getPerpQuote } from './get-perp-quote'
import { internalPerpBroadcast } from './internal-perp-broadcast'
import { internalMembershipBroadcast } from './internal-membership-broadcast'
import { internalSportsBroadcast } from './internal-sports-broadcast'
import { internalSportsCorrection } from './internal-sports-correction'
import { getPerpFundingEvents } from './get-perp-funding-events'
import { getPerpEvents } from './get-perp-events'
import {
  createPerpSuggestion,
  getPerpSuggestions,
  hidePerpSuggestion,
  votePerpSuggestion,
} from './perp-suggestions'
import { deleteGroup } from './delete-group'
import { deleteMe } from './delete-me'
import { dismissmodalert } from './dismiss-mod-alert'
import { donate } from './donate'
import { editComment } from './edit-comment'
import { fetchLinkPreview } from './fetch-link-preview'
import { followContract } from './follow-contract'
import { generateAIAnswers } from './generate-ai-answers'
import { generateAIDescription } from './generate-ai-description'
import { generateAIMarketSuggestions } from './generate-ai-market-suggestions'
import { getSingleAnswer } from './get-answer'
import { getBetPointsBetween, getBets } from './get-bets'
import { getBettorsFromBetIds } from './get-bettors-from-bet-ids'
import { getCashouts } from './get-cashouts'
import {
  getCommentThread,
  getContractCommentThreads,
} from './get-comment-threads'
import { getComments, getUserComments } from './get-comments'
import { getContract } from './get-contract'
import { getContractAnswers } from './get-contract-answers'
import { getContractTopics } from './get-contract-topics'
import { getCurrentPrivateUser } from './get-current-private-user'
import { createPersonalApiKey, getApiKeyStatus } from './api-key'
import { getDailyChangedMetricsAndContracts } from './get-daily-changed-metrics-and-contracts'
import { getDashboardFromSlug } from './get-dashboard-from-slug'
import { getFollowedGroups } from './get-followed-groups'
import { getFreeLoanAvailable } from './get-free-loan-available'
import { getGroup } from './get-group'
import { getGroups } from './get-groups'
import { getHeadlines, getPoliticsHeadlines } from './get-headlines'
import { getLeaderboard } from './get-leaderboard'
import { getLeagues } from './get-leagues'
import { getManaSupply } from './get-mana-supply'
import { getManagrams } from './get-managrams'
import { getMarket } from './get-market'
import { getMarketContext } from './get-market-context'
import { getMarketLoanMax } from './get-market-loan-max'
import { getMarketProb } from './get-market-prob'
import { getMarketProbs } from './get-market-probs'
import { getMarketProbsHistory } from './get-market-probs-history'
import { getMarketsByIds } from './get-markets'
import { getWrapped } from './get-wrapped'
import { getMe } from './get-me'
import { getModReports } from './get-mod-reports'
import { getNextLoanAmount } from './get-next-loan-amount'
import { getPositions } from './get-positions'
import { getPredictle } from './get-predictle-markets'
import { getPredictlePercentile } from './get-predictle-percentile'
import { getPredictleResult } from './get-predictle-result'
import { getRelatedMarkets } from './get-related-markets'
import { getRelatedMarketsByGroup } from './get-related-markets-by-group'
import { getTopicDashboards } from './get-topic-dashboards'
import { getTopicTopics } from './get-topic-topics'
import { getTxns } from './get-txns'
import { getLiteUser, getUserById, getUserByUsername } from './get-user'
import { getUserBans } from './get-user-bans'
import { getUserPortfolio } from './get-user-portfolio'
import { getUserPortfolioHistory } from './get-user-portfolio-history'
import { getUserPrivateData } from './get-user-private-data'
import { getUsers } from './get-users'
import { getUserBalancesByIds, getUsersByIds } from './get-users-by-ids'
import { getWatchedMarkets } from './get-watched-markets'
import { completeCashoutRequest } from './gidx/complete-cashout-request'
import { type APIHandler } from './helpers/endpoint'
import { hideComment } from './hide-comment'
import { leaveReview } from './leave-review'
import { managram } from './managram'
import { pinComment } from './pin-comment'
import { placeBet } from './place-bet'
import { setPushToken } from './push-token'
import { addOrRemoveReaction } from './reaction'
import { refreshAllClients } from './refresh-all-clients'
import { removeBoost } from './remove-boost'
import { removeLiquidity } from './remove-liquidity'
import { getLiquidityWithdrawalPreview } from './get-liquidity-withdrawal-preview'
import { resolveMarket } from './resolve-market'
import { savePredicleResult } from './save-predictle-result'
import { saveTwitchCredentials } from './save-twitch-credentials'
import {
  getRecentMarkets,
  searchMarketsFull,
  searchMarketsLite,
} from './search-contracts'
import { searchGroups, searchMyGroups } from './search-groups'
import { searchUsers } from './search-users'
import { rebalancePosition } from './rebalance-position'
import { sellShares } from './sell-shares'
import { setnews } from './set-news'
import { superBanUser } from './super-ban-user'
import { toggleSystemTradingStatus } from './toggle-system-status'
import { unresolve } from './unresolve'
import { recordLearnStep } from './record-learn-step'
import { updateMe } from './update-me'
import { updateModReport } from './update-mod-report'
import { updateNotifSettings } from './update-notif-settings'
import { updatePrivateUser } from './update-private-user'
import { setJobInterest } from './set-job-interest'
import { getJobInterest } from './get-job-interest'
import { setJobApplied } from './set-job-applied'
import { adminJobAlert } from './admin-job-alert'
import { getMnxInviteLink } from './get-mnx-invite-link'

import { createCategory } from './create-category'
import { createTask } from './create-task'
import { getCategories } from './get-categories'
import { getTasks } from './get-tasks'
import { updateCategory } from './update-category'
import { updateTask } from './update-task'

import { adminDeleteUser } from './admin-delete-user'
import { adminGetRelatedUsers } from './admin-get-related-users'
import { adminGetUserInfo } from './admin-get-user-info'
import { adminIpBanUser } from './admin-ip-ban-user'
import { adminRecoverUser } from './admin-recover-user'
import { adminSetBonusEligibility } from './admin-set-bonus-eligibility'
import { adminSetPrizeEligibility } from './admin-set-prize-eligibility'
import { adminFlagForVerification } from './admin-flag-for-verification'
import { adminSearchUsersByEmail } from './admin-search-users-by-email'
import { anonymizeUser } from './anonymize-user'
import { buyCharityGiveawayTickets } from './buy-charity-giveaway-tickets'
import { claimCharityChampion } from './claim-charity-champion'
import { selectCharityGiveawayWinner } from './select-charity-giveaway-winner'
import { getSweepstakes } from './get-sweepstakes'
import { buySweepstakesTickets } from './buy-sweepstakes-tickets'
import { claimFreeSweepstakesTicket } from './claim-free-sweepstakes-ticket'
import { getSweepstakesSales } from './get-sweepstakes-sales'
import { selectSweepstakesWinners } from './select-sweepstakes-winners'
import { checkBitcoinBlock } from './check-bitcoin-block'
import { claimSweepstakesPrize } from './claim-sweepstakes-prize'
import { getSweepstakesPrizeClaim } from './get-sweepstakes-prize-claim'
import { adminGetPrizeClaims } from './admin-get-prize-claims'
import { adminUpdatePrizePayment } from './admin-update-prize-payment'
import { adminDeletePrizeClaim } from './admin-delete-prize-claim'
import { adminGetManaSales } from './admin-get-mana-sales'
import { adminGetTopWhaleUsers } from './admin-get-top-whale-users'
import { adminGetNewUsers } from './admin-get-new-users'
import {
  adminSportsLeagueAutomation,
  adminSetSportsLeagueAutomation,
} from './admin-sports-league-automation'
import {
  adminSportsCreationSettings,
  adminSetSportsCreationBudget,
  adminCreateBdlMarkets,
} from './admin-sports-bdl'
import { adminSportsBdlCompetitions } from './admin-sports-bdl-competitions'
import { adminSportsFixtures } from './admin-sports-fixtures'
import { adminSportsCreateMarkets } from './admin-sports-create-markets'
import { adminSportsCreateOddsMarkets } from './admin-sports-create-odds-markets'
import { adminSportsCreateF1Markets } from './admin-sports-create-f1-markets'
import { adminSportsBdlAttention } from './admin-sports-bdl-attention'
import { adminSportsProviderUsage } from './admin-sports-provider-usage'
import { linkMarket, unlinkMarket } from './link-market'
import { getMarketLinksHandler } from './get-market-links'
import {
  adminSportsCompetitionSwitches,
  adminSportsSetCompetitionSwitch,
} from './admin-sports-competition-switches'
import {
  adminSportsKickoffLiquidity,
  adminSportsSetKickoffLiquidityMode,
} from './admin-sports-kickoff-liquidity'
import {
  adminSportsScorePolling,
  adminSportsSetScorePolling,
} from './admin-sports-score-polling'
import { sportsMarkets } from './sports-markets'
import { sportsSchedule } from './sports-schedule'
import { sportsIndex } from './sports-index'
import { sportsLeaderboards } from './sports-leaderboards'
import { electionLeaderboards } from './election-leaderboards'
import { adminSportsResolve } from './admin-sports-resolve'
import { adminSportsCommunityMarket } from './admin-sports-community-market'
import { adminSportsInitCommunity } from './admin-sports-init-community'
import { getSweepstakesList } from './get-sweepstakes-list'
import { adminAnnouncePrizeDrawing } from './admin-announce-prize-drawing'
import { checkSweepstakesGeo } from './check-sweepstakes-geo'
import { adminCreateSweepstakes } from './admin-create-sweepstakes'
import { getCharityGiveawayList } from './get-charity-giveaway-list'
import { getCryptoPurchaseStatus } from './get-crypto-purchase-status'
import { createDaimoSession } from './create-daimo-session'
import { createCryptoOrder } from './create-crypto-order'
import { getCryptoOrder } from './get-crypto-order'
import { cancelCryptoOrder } from './cancel-crypto-order'
import { getPersonalizedManaOffers } from './get-personalized-mana-offers'
import { activatePersonalizedManaOffers } from './activate-personalized-mana-offers'
import { releasePersonalizedManaOfferLock } from './release-personalized-mana-offer-lock'
import { dismissPersonalizedManaOffer } from './dismiss-personalized-mana-offer'
import { adminCreateCharityGiveaway } from './admin-create-charity-giveaway'
import { adminUpdateCharityGiveawayPrize } from './admin-update-charity-giveaway-prize'
import { createPost } from './create-post'
import { createPostComment } from './create-post-comment'
import { deleteSpamComments } from './delete-spam-comments'
import { dismissUserReport } from './dismiss-user-report'
import { getUserReports } from './get-user-reports'
import { editPostComment, updatePostComment } from './edit-post-comment'
import { followPost } from './follow-post'
import {
  generateAIDateRanges,
  regenerateDateMidpoints,
} from './generate-ai-date-ranges'
import {
  generateAINumericRanges,
  regenerateNumericMidpoints,
} from './generate-ai-numeric-ranges'
import { generateConciseTitle } from './generate-concise-title'
import { getCharityGiveaway } from './get-charity-giveaway'
import { getCharityGiveawaySales } from './get-charity-giveaway-sales'
import { getCloseDateEndpoint } from './get-close-date'
import {
  getContractOptionVoters,
  getContractVoters,
} from './get-contract-voters'
import { getMarketProps } from './get-market-props'
import { getPostTipInfo } from './get-post-tip-info'
import { getPosts } from './get-posts'
import { getReactions } from './get-reactions'
import { getSeasonInfo } from './get-season-info'
import { getShopItems } from './get-shop-items'
import { getShopStats } from './get-shop-stats'
import { getSiteActivity } from './get-site-activity'
import { getSportsGames } from './get-sports-games'
import { getSuspectedSpamComments } from './get-suspected-spam-comments'
import { getUserAchievements } from './get-user-achievements'
import { setShowcasePins } from './set-showcase-pins'
import { claimTrophy } from './claim-trophy'
import { unclaimTrophy } from './unclaim-trophy'
import { getUserTrophies } from './get-user-trophies'
import { getUserCalibration } from './get-user-calibration'
import { getUserContractMetricsWithContracts } from './get-user-contract-metrics-with-contracts'
import { getUserLastActiveTime } from './get-user-last-active-time'
import { inferNumericUnit } from './infer-numeric-unit'
import {
  markNotificationRead,
  markNotificationsRead,
} from './mark-all-notifications'
import { markallnotificationsnew } from './mark-all-notifications-new'
import {
  deleteMarketDraft,
  getMarketDrafts,
  saveMarketDraft,
} from './market-drafts'
import {
  applyPendingClarification,
  cancelPendingClarification,
  getPendingClarifications,
} from './pending-clarifications'
import { purchaseContractBoost } from './purchase-boost'
import { referUser } from './refer-user'
import { getReferralEarnings } from './get-referral-earnings'
import { cancelMerchOrder } from './cancel-merch-order'
import { getMerchOrders } from './get-merch-orders'
import { getMerchStockStatus } from './get-merch-stock-status'
import { getUserMerchOrders } from './get-user-merch-orders'
import { toggleMerchStock } from './toggle-merch-stock'
import { getMembershipGrants } from './get-membership-grants'
import { adminGrantMembershipDays } from './admin-grant-membership-days'
import { shopCancelSubscription } from './shop-cancel-subscription'
import { shopPurchase } from './shop-purchase'
import { shopPurchaseMerch } from './shop-purchase-merch'
import { getTicketStock } from './get-ticket-stock'
import { getTicketOrders } from './get-ticket-orders'
import { shopResetAll } from './shop-reset-all'
import { shopShippingRates } from './shop-shipping-rates'
import { shopToggle } from './shop-toggle'
import { shopUpdateMetadata } from './shop-update-metadata'
import { updatePost } from './update-post'
import { validateiap } from './validate-iap'

export const handlers: { [k in APIPath]: APIHandler<k> } = {
  'refresh-all-clients': refreshAllClients,
  'recover-user': adminRecoverUser,
  'get-user-info': adminGetUserInfo,
  'admin-delete-user': adminDeleteUser,
  'admin-ip-ban-user': adminIpBanUser,
  'admin-set-bonus-eligibility': adminSetBonusEligibility,
  'admin-set-prize-eligibility': adminSetPrizeEligibility,
  'admin-flag-for-verification': adminFlagForVerification,
  'admin-get-related-users': adminGetRelatedUsers,
  'admin-search-users-by-email': adminSearchUsersByEmail,
  'anonymize-user': anonymizeUser,
  bet: placeBet,
  'multi-bet': placeMultiBet,
  'follow-contract': followContract,
  'bet/cancel/:betId': cancelBet,
  'market/:contractId/sell': sellShares,
  'market/:contractId/rebalance': rebalancePosition,
  bets: getBets,
  'bet-points': getBetPointsBetween,
  'get-bettors-from-bet-ids': getBettorsFromBetIds,
  'get-notifications': getNotifications,
  'get-channel-memberships': getChannelMemberships,
  'get-channel-messages': getChannelMessages,
  'get-channel-seen-time': getLastSeenChannelTime,
  'set-channel-seen-time': setChannelLastSeenTime,
  'get-contract': getContract,
  comment: createComment,
  'comment-threads': getContractCommentThreads,
  'comment-thread': getCommentThread,
  'hide-comment': hideComment,
  'edit-comment': editComment,
  'leave-review': leaveReview,
  'pin-comment': pinComment,
  comments: getComments,
  market: createMarket,
  'market/:contractId/group': addOrRemoveTopicFromContract,
  'market/:contractId/groups': getContractTopics,
  'group/:slug': getGroup,
  'group/by-id/:id': getGroup,
  'group/by-id/:id/markets': ({ id, limit }, ...rest) =>
    getMarkets({ groupId: id, limit }, ...rest),
  'group/:slug/delete': deleteGroup,
  'group/by-id/:id/delete': deleteGroup,
  'group/:slug/block': blockGroup,
  'group/:slug/unblock': unblockGroup,
  'group/by-id/:topId/group/:bottomId': addOrRemoveTopicFromTopic,
  'group/:slug/groups': getTopicTopics,
  'group/:slug/dashboards': getTopicDashboards,
  'group/by-id/:id/groups': getTopicTopics,
  groups: getGroups,
  'market/:id': getMarket,
  'market/:id/lite': ({ id }) => getMarket({ id, lite: true }),
  'market/:id/prob': getMarketProb,
  'market-probs': getMarketProbs,
  'market-probs-history': getMarketProbsHistory,
  'answer/:answerId': getSingleAnswer,
  'market/:contractId/answers': getContractAnswers,
  'markets-by-ids': getMarketsByIds,
  'slug/:slug': getMarket,
  'market/:contractId/update': updateMarket,
  'market/:contractId/close': closeMarket,
  'market/:contractId/resolve': resolveMarket,
  'market/:contractId/add-liquidity': addLiquidity,
  'market/:contractId/remove-liquidity': removeLiquidity,
  'market/:contractId/liquidity-withdrawal-preview':
    getLiquidityWithdrawalPreview,
  'market/:contractId/add-bounty': addBounty,
  'market/:contractId/award-bounty': awardBounty,
  'market/:contractId/answer': createAnswerCPMM,
  'market/:contractId/block': blockMarket,
  'market/:contractId/unblock': unblockMarket,
  'get-user-limit-orders-with-contracts': getUserLimitOrdersWithContracts,
  'get-interesting-groups-from-views': getInterestingGroupsFromViews,
  leagues: getLeagues,
  markets: getMarkets,
  'search-markets': searchMarketsLite,
  'search-markets-full': searchMarketsFull,
  'recent-markets': getRecentMarkets,
  managram: managram,
  managrams: getManagrams,
  manalink: createManalink,
  donate: donate,
  'convert-cash-to-mana': convertCashToMana,
  'convert-sp-to-mana': convertSpiceToMana,
  'market/:id/positions': getPositions,
  me: getMe,
  'record-learn-step': recordLearnStep,
  'me/update': updateMe,
  'me/delete': deleteMe,
  'me/private': getCurrentPrivateUser,
  'me/private/update': updatePrivateUser,
  'me/api-key': getApiKeyStatus,
  'me/api-key/create': createPersonalApiKey,
  'get-user-private-data': getUserPrivateData,
  'user/by-id/:id': getUserById,
  'user/by-id/:id/lite': getLiteUser,
  'user/:username': getUserByUsername,
  'user/:username/lite': getLiteUser,
  'user/:username/bets': (...props) => getBets(...props),
  'user/by-id/:id/block': blockUser,
  'user/by-id/:id/unblock': unblockUser,
  users: getUsers,
  'users/by-id': getUsersByIds,
  'users/by-id/balance': getUserBalancesByIds,
  'search-users': searchUsers,
  react: addOrRemoveReaction,
  'save-twitch': saveTwitchCredentials,
  'set-push-token': setPushToken,
  'update-notif-settings': updateNotifSettings,
  'set-job-interest': setJobInterest,
  'get-job-interest': getJobInterest,
  'set-job-applied': setJobApplied,
  'admin-job-alert': adminJobAlert,
  'get-mnx-invite-link': getMnxInviteLink,
  headlines: getHeadlines,
  'politics-headlines': getPoliticsHeadlines,
  post: post,
  'fetch-link-preview': fetchLinkPreview,
  'request-loan': requestLoan,
  'repay-loan': repayLoan,
  'get-total-loan-amount': getTotalLoanAmount,
  'get-related-markets': getRelatedMarkets,
  'get-related-markets-by-group': getRelatedMarketsByGroup,
  'get-market-context': getMarketContext,
  'set-bot-status': setbotstatus,
  'ban-user': banuser,
  'dismiss-mod-alert': dismissmodalert,
  'super-ban-user': superBanUser,
  'get-user-bans': getUserBans,
  'get-boost-analytics': getBoostAnalytics,
  'get-boost-history': getBoostHistory,
  'set-news': setnews,
  'search-groups': searchGroups,
  'search-my-groups': searchMyGroups,
  'get-groups-with-top-contracts': getGroupsWithTopContracts,
  'get-balance-changes': getBalanceChanges,
  'get-posts': getPosts,
  'get-post-tip-info': getPostTipInfo,
  'get-seen-market-ids': getSeenMarketIds,
  'record-contract-view': recordContractView,
  'get-dashboard-from-slug': getDashboardFromSlug,
  'create-public-chat-message': createPublicChatMessage,
  unresolve: unresolve,
  'create-perp': createPerp,
  'internal-perp-order-effects': internalPerpOrderEffects,
  'get-perp-order': getPerpOrder,
  'place-perp-trade': placePerpTrade,
  'close-perp-position': closePerpPosition,
  'update-perp-config': updatePerpConfig,
  'add-perp-subsidy': addPerpSubsidy,
  'get-mnx-dashboard': getMnxDashboard,
  'get-model-classifications': getModelClassifications,
  'set-model-classification': setModelClassification,
  'get-openrouter-lab-classifications': getOpenRouterLabClassifications,
  'set-openrouter-lab-classification': setOpenRouterLabClassification,
  'get-oracle-price': getOraclePrice,
  'get-oracle-price-series': getOraclePriceSeries,
  'get-known-oracle-feeds': getKnownOracleFeeds,
  'internal-write-oracle-price': internalWriteOraclePrice,
  'get-perp-positions': getPerpPositions,
  'get-perp-quote': getPerpQuote,
  'internal-perp-broadcast': internalPerpBroadcast,
  'internal-membership-broadcast': internalMembershipBroadcast,
  'internal-sports-broadcast': internalSportsBroadcast,
  'internal-sports-correction': internalSportsCorrection,
  'get-perp-funding-events': getPerpFundingEvents,
  'get-perp-events': getPerpEvents,
  'get-perp-suggestions': getPerpSuggestions,
  'create-perp-suggestion': createPerpSuggestion,
  'vote-perp-suggestion': votePerpSuggestion,
  'hide-perp-suggestion': hidePerpSuggestion,
  'get-followed-groups': getFollowedGroups,
  'get-watched-markets': getWatchedMarkets,
  'unique-bet-group-count': getUniqueBetGroupCount,
  'record-contract-interaction': recordContractInteraction,
  'get-user-portfolio': getUserPortfolio,
  'get-user-portfolio-history': getUserPortfolioHistory,
  createuser: createuser,
  'verify-phone-number': verifyPhoneNumber,
  'request-otp': requestOTP,
  'multi-sell': multiSell,
  'get-feed': getFeed,
  'get-browse-personalization': getBrowsePersonalization,
  'get-unified-feed': getUnifiedFeed,
  'get-mana-supply': getManaSupply,
  'update-mod-report': updateModReport,
  'get-mod-reports': getModReports,
  'search-contract-positions': searchContractPositions,
  'get-txn-summary-stats': getTxnSummaryStats,
  'get-mana-summary-stats': getManaSummaryStats,
  'get-active-user-mana-stats': getActiveUserManaStats,
  'get-top-markets-yesterday': getTopMarketsYesterday,
  'register-gidx': register,
  'get-checkout-session-gidx': getCheckoutSession,
  'complete-checkout-session-gidx': completeCheckoutSession,
  'complete-cashout-session-gidx': completeCashoutSession,
  'complete-cashout-request': completeCashoutRequest,
  'get-verification-status-gidx': getVerificationStatus,
  'upload-document-gidx': uploadDocument,
  'get-verification-documents-gidx': getVerificationDocuments,
  'get-monitor-status-gidx': getMonitorStatus,
  // iDenfy identity verification
  'create-idenfy-session': createIdenfySession,
  'get-idenfy-status': getIdenfyStatus,
  'get-idenfy-stats': getIdenfyStats,
  'get-surface-funnels': getSurfaceFunnels,
  'get-best-comments': getBestComments,
  'record-comment-view': recordCommentView,
  'get-cashouts': getCashouts,
  txns: getTxns,
  'toggle-system-trading-status': toggleSystemTradingStatus,
  leaderboard: getLeaderboard,
  'get-daily-changed-metrics-and-contracts': getDailyChangedMetricsAndContracts,
  'generate-ai-market-suggestions': generateAIMarketSuggestions,
  'generate-ai-description': generateAIDescription,
  'generate-ai-answers': generateAIAnswers,
  'check-poll-suggestion': checkPollSuggestion,
  'cast-poll-vote': castpollvote,
  'get-next-loan-amount': getNextLoanAmount,
  'get-free-loan-available': getFreeLoanAvailable,
  'claim-free-loan': claimFreeLoan,
  'get-market-loan-max': getMarketLoanMax,
  'check-sports-event': checkSportsEvent,
  'create-task': createTask,
  'update-task': updateTask,
  'create-category': createCategory,
  'get-categories': getCategories,
  'update-category': updateCategory,
  'get-tasks': getTasks,
  'get-site-activity': getSiteActivity,
  'get-sports-games': getSportsGames,
  'get-market-props': getMarketProps,
  'get-user-contract-metrics-with-contracts':
    getUserContractMetricsWithContracts,
  validateIap: validateiap,
  'comment-reactions': getReactions,
  'mark-all-notifications-new': markallnotificationsnew,
  'get-contract-voters': getContractVoters,
  'get-contract-option-voters': getContractOptionVoters,
  'purchase-boost': purchaseContractBoost,
  'remove-boost': removeBoost,
  'generate-ai-numeric-ranges': generateAINumericRanges,
  'regenerate-numeric-midpoints': regenerateNumericMidpoints,
  'infer-numeric-unit': inferNumericUnit,
  'generate-ai-date-ranges': generateAIDateRanges,
  'regenerate-date-midpoints': regenerateDateMidpoints,
  'generate-concise-title': generateConciseTitle,
  'get-close-date': getCloseDateEndpoint,
  'refer-user': referUser,
  'get-referral-earnings': getReferralEarnings,
  'create-post-comment': createPostComment,
  'create-social-post': createSocialPost,
  'edit-social-post': editSocialPost,
  'delete-social-post': deleteSocialPost,
  'get-social-posts': getSocialPosts,
  'get-social-post': getSocialPost,
  'get-social-likers': getSocialLikers,
  'repost-social-post': repostSocialPost,
  'set-social-thread-subscription': setSocialThreadSubscription,
  'create-post': createPost,
  'update-post': updatePost,
  'update-post-comment': updatePostComment,
  'save-market-draft': saveMarketDraft,
  'get-market-drafts': getMarketDrafts,
  'delete-market-draft': deleteMarketDraft,
  'get-season-info': getSeasonInfo,
  'mark-notification-read': markNotificationRead,
  'mark-notifications-read': markNotificationsRead,
  'dismiss-user-report': dismissUserReport,
  'get-user-reports': getUserReports,
  'follow-post': followPost,
  'edit-post-comment': editPostComment,
  'user-comments': getUserComments,
  'get-user-last-active-time': getUserLastActiveTime,
  'get-user-achievements': getUserAchievements,
  'set-showcase-pins': setShowcasePins,
  'claim-trophy': claimTrophy,
  'unclaim-trophy': unclaimTrophy,
  'get-user-trophies': getUserTrophies,
  'get-user-calibration': getUserCalibration,
  'get-wrapped': getWrapped,
  'get-pending-clarifications': getPendingClarifications,
  'apply-pending-clarification': applyPendingClarification,
  'cancel-pending-clarification': cancelPendingClarification,
  'get-predictle-markets': getPredictle,
  'save-predictle-result': savePredicleResult,
  'get-predictle-result': getPredictleResult,
  'get-charity-giveaway': getCharityGiveaway,
  'get-charity-giveaway-list': getCharityGiveawayList,
  'get-crypto-purchase-status': getCryptoPurchaseStatus,
  'create-daimo-session': createDaimoSession,
  'create-crypto-order': createCryptoOrder,
  'get-crypto-order': getCryptoOrder,
  'cancel-crypto-order': cancelCryptoOrder,
  'get-personalized-mana-offers': getPersonalizedManaOffers,
  'activate-personalized-mana-offers': activatePersonalizedManaOffers,
  'release-personalized-mana-offer-lock': releasePersonalizedManaOfferLock,
  'dismiss-personalized-mana-offer': dismissPersonalizedManaOffer,
  'buy-charity-giveaway-tickets': buyCharityGiveawayTickets,
  'get-charity-giveaway-sales': getCharityGiveawaySales,
  'select-charity-giveaway-winner': selectCharityGiveawayWinner,
  'get-sweepstakes': getSweepstakes,
  'buy-sweepstakes-tickets': buySweepstakesTickets,
  'claim-free-sweepstakes-ticket': claimFreeSweepstakesTicket,
  'get-sweepstakes-sales': getSweepstakesSales,
  'get-sweepstakes-list': getSweepstakesList,
  'select-sweepstakes-winners': selectSweepstakesWinners,
  'check-bitcoin-block': checkBitcoinBlock,
  'claim-sweepstakes-prize': claimSweepstakesPrize,
  'get-sweepstakes-prize-claim': getSweepstakesPrizeClaim,
  'admin-create-sweepstakes': adminCreateSweepstakes,
  'admin-announce-prize-drawing': adminAnnouncePrizeDrawing,
  'check-sweepstakes-geo': checkSweepstakesGeo,
  'admin-create-charity-giveaway': adminCreateCharityGiveaway,
  'admin-update-charity-giveaway-prize': adminUpdateCharityGiveawayPrize,
  'admin-get-prize-claims': adminGetPrizeClaims,
  'admin-update-prize-payment': adminUpdatePrizePayment,
  'admin-delete-prize-claim': adminDeletePrizeClaim,
  'admin-get-mana-sales': adminGetManaSales,
  'admin-get-top-whale-users': adminGetTopWhaleUsers,
  'admin-get-new-users': adminGetNewUsers,
  'admin-sports-fixtures': adminSportsFixtures,
  'admin-sports-create-markets': adminSportsCreateMarkets,
  'admin-sports-create-odds-markets': adminSportsCreateOddsMarkets,
  'admin-sports-create-f1-markets': adminSportsCreateF1Markets,
  'admin-sports-bdl-attention': adminSportsBdlAttention,
  'admin-sports-provider-usage': adminSportsProviderUsage,
  'link-market': linkMarket,
  'unlink-market': unlinkMarket,
  'get-market-links': getMarketLinksHandler,
  'admin-sports-league-automation': adminSportsLeagueAutomation,
  'admin-set-sports-league-automation': adminSetSportsLeagueAutomation,
  'admin-sports-creation-settings': adminSportsCreationSettings,
  'admin-sports-set-creation-budget': adminSetSportsCreationBudget,
  'admin-sports-create-bdl-markets': adminCreateBdlMarkets,
  'admin-sports-bdl-competitions': adminSportsBdlCompetitions,
  'admin-sports-competition-switches': adminSportsCompetitionSwitches,
  'admin-sports-set-competition-switch': adminSportsSetCompetitionSwitch,
  'admin-sports-kickoff-liquidity': adminSportsKickoffLiquidity,
  'admin-sports-set-kickoff-liquidity-mode': adminSportsSetKickoffLiquidityMode,
  'admin-sports-score-polling': adminSportsScorePolling,
  'admin-sports-set-score-polling': adminSportsSetScorePolling,
  'sports-markets': sportsMarkets,
  'sports-schedule': sportsSchedule,
  'sports-index': sportsIndex,
  'sports-leaderboards': sportsLeaderboards,
  'election-leaderboards': electionLeaderboards,
  'admin-sports-resolve': adminSportsResolve,
  'admin-sports-community-market': adminSportsCommunityMarket,
  'admin-sports-init-community': adminSportsInitCommunity,
  'get-predictle-percentile': getPredictlePercentile,
  'get-shop-items': getShopItems,
  'get-shop-stats': getShopStats,
  'shop-purchase': shopPurchase,
  'shop-purchase-merch': shopPurchaseMerch,
  'get-ticket-stock': getTicketStock,
  'get-ticket-orders': getTicketOrders,
  'shop-shipping-rates': shopShippingRates,
  'shop-reset-all': shopResetAll,
  'shop-toggle': shopToggle,
  'get-membership-grants': getMembershipGrants,
  'admin-grant-membership-days': adminGrantMembershipDays,
  'shop-cancel-subscription': shopCancelSubscription,
  'shop-update-metadata': shopUpdateMetadata,
  'claim-charity-champion': claimCharityChampion,
  'get-suspected-spam-comments': getSuspectedSpamComments,
  'delete-spam-comments': deleteSpamComments,
  'get-merch-orders': getMerchOrders,
  'get-merch-stock-status': getMerchStockStatus,
  'toggle-merch-stock': toggleMerchStock,
  'cancel-merch-order': cancelMerchOrder,
  'get-user-merch-orders': getUserMerchOrders,
} as const
