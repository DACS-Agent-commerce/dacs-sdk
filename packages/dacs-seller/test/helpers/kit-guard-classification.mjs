// Classification of every function a shipped seller module exports (51-3):
// an effect entry is guarded (the entries it reaches are named, and each is
// listed in kit-operation-guard.test.mjs), anything else signs, sends and
// rebroadcasts nothing itself. A new export fails the sweep until it is added
// here. src/index.mjs only re-exports functions classified below.
export const EXPORT_CLASSIFICATION = Object.freeze({
  'src/cli/config.mjs': { effect: {}, pure: ['SellerConfigError', 'assertConfigBindsDirectory', 'assertSellerConfigComplete', 'commandProfileRefusal', 'credentialAgeReport', 'differingListingTerms', 'listingTermsFromConfig', 'listingTermsFromListing', 'parseSellerConfig',
    'parseSellerConfigForInstallation', 'readBoundSellerConfig', 'sellerApprovalFromConfig', 'sellerClockBounds', 'sellerEnrollmentTrustPin', 'sellerReceiptFeeCeilings', 'sellerRelay', 'verifyPackagedProfile'] },
  'src/cli/init.mjs': { effect: {}, pure: ['readStoredIdentity', 'runInit'] },
  // The session key command writes one local key file and signs and sends nothing.
  'src/cli/session-key.mjs': { effect: {}, pure: ['readSellerSessionKey', 'runSessionKey'] },
  // The operator's command only reads approval files and the ledger, and publishes decision and abort files; it signs nothing.
  'src/cli/approvals.mjs': { effect: {}, pure: ['readLedger', 'readStatusApprovals', 'runApprovals'] },
  // The backup's name classifier only judges relative paths; it reads and writes nothing.
  'src/cli/backup-allowlist.mjs': { effect: {}, pure: ['classifyDataDirectoryEntry'] },
  // The backup command copies stores under the state lock into a new directory; it signs and sends nothing.
  'src/cli/backup.mjs': { effect: {}, pure: ['runBackup'] },
  'src/cli/usage-error.mjs': { effect: {}, pure: ['usageError'] },
  'src/cli/config-error.mjs': { effect: {}, pure: ['SellerConfigError'] },
  // The preflight reads the config, key, node and TLS files; it signs, sends and writes nothing.
  'src/cli/doctor.mjs': { effect: {}, pure: ['doctorExitCode', 'keyFailure', 'renderDoctorReport', 'runDoctor'] },
  // The doctor's transport store reports open the store read-only and write, sign and send nothing.
  'src/cli/doctor-reports.mjs': { effect: {}, pure: ['readAdmissionCleanupReport', 'readOpenOrders', 'readSellerCapacityReport'] },
  // The Listing check reads stage records and the chain through the passive reader; the running checks read the public origin.
  'src/cli/doctor-listing-check.mjs': { effect: {}, pure: ['checkPublishedListing'] },
  'src/cli/doctor-result.mjs': { effect: {}, pure: ['certificateDaysLeft', 'checkResult', 'failedCheck'] },
  'src/cli/doctor-running.mjs': { effect: {}, pure: ['checkRunningSeller'] },
  // The approval files are named and parsed without I/O; the channel publishes asks and reads decisions, and signs nothing.
  'src/cli/approval-files.mjs': { effect: {}, pure: ['abortRecord', 'approvalIdOfName', 'approvalPaths', 'askSummary', 'decisionRecord', 'jobIdOfAbortName', 'parseAbort', 'parseAskSummary', 'parseDecision'] },
  // serveApprovalAborts reaches compensation only through the entry its caller passes in.
  'src/cli/approval-channel.mjs': { effect: {}, pure: ['openApprovalChannel', 'serveApprovalAborts'] },
  // The Directory hint posts to the Directory, so it checks the guard itself, before DNS and again right before the POST.
  'src/cli/directory-hint.mjs': { effect: { postDirectoryHint: ['postDirectoryHint'] }, pure: [] },
  'src/cli/listing-create-history.mjs': { effect: {}, pure: ['retainedCreateAction'] },
  'src/cli/listing-history-scan.mjs': { effect: {}, pure: ['createListingHistoryScanner', 'scanListingHistory'] },
  'src/cli/listing-publication-record.mjs': { effect: {}, pure: ['isListingBody', 'listingRefusal', 'publishListingStage', 'readListingPublication', 'syncListingStages', 'unsignedListingIdentity', 'validateListingStageRecord'] },
  'src/cli/listing-publish.mjs': { effect: { runListingPublish: ['runListingPublish'] }, pure: ['assertTp1ListingTerms'] },
  // The opener builds the port (guarded at construction) and the publisher; every signature and send it makes runs in a pass of
  // the guarded effect boundary. Its returned members are classified in RETURNED_CLASSIFICATION.
  'src/cli/listing-publish-effects.mjs': { effect: { openListingPublication: ['createSellerWalletSession'] }, pure: ['earlyPublicationRunning'] },
  'src/cli/main.mjs': { effect: {}, pure: ['main', 'parseCliArguments'] },
  'src/cli/node-identity.mjs': { effect: {}, pure: ['deriveWalletIdentity', 'generateWalletMnemonic', 'validateMnemonic'] },
  // One read-only TLS connection to a public origin; it signs and writes nothing.
  'src/cli/public-tls.mjs': { effect: {}, pure: ['withAdmittedTlsConnection'] },
  'src/cli/held-write-report.mjs': { effect: {}, pure: ['keptCreatesIn', 'readHeldWrite'] },
  'src/cli/report-limits.mjs': { effect: {}, pure: ['escapeRawControls', 'filesystemCause', 'readBoundedDirectory', 'readBoundedFile'] },
  'src/cli/status.mjs': { effect: {}, pure: ['domainLinks', 'paymentReviewLines', 'runStatus'] },
  // The retained Listing CREATE is sent only inside a pass of the guarded effect boundary, and the start's capability factory checks
  // the guard and builds the guarded port; the other pieces read or build values.
  'src/cli/seller-composition.mjs': { effect: { dispatchRetainedListingCreate: ['effectBoundary'], createSellerCapabilityFactory: ['createSellerCapabilityFactory', 'createSellerWalletSession'] },
    pure: ['assertConfigMatchesListing', 'assertRetainedKitSignaturesReusable', 'capabilityStep', 'listenerOptions', 'readListingCreateHistory', 'readPackagedListingEvidence',
      'readRetainedListingPins', 'sellerJournalMode', 'sellerListingRailResolution', 'sellerNodeConnection', 'sellerPublicationAuthority', 'sellerPublications',
      'sellerStageInputs', 'verifyPackagedListingEvidence'] },
  // The approvers only decide; a write they approve signs inside the guarded boundary.
  'src/cli/seller-approvers.mjs': { effect: {}, pure: ['capabilityUnavailable', 'createSellerApprovers'] },
  'src/cli/service-producer.mjs': { effect: {}, pure: ['loadServiceProducer', 'resolveProducerReportSize', 'resolveServiceReportSize'] },
  // The start's enrollment source: the verified enrollment reader, opened only while the guard admits.
  'src/cli/seller-enrollment-source.mjs': { effect: { createSellerEnrollmentSource: ['createSellerEnrollmentSource'] }, pure: [] },
  // The session capabilities are built by guarded constructors; building them signs and sends nothing.
  'src/cli/testnet-capabilities.mjs': { effect: {}, pure: ['buildSessionCapabilities'] },
  // `start` runs the host, which builds the guarded capabilities; the testnet admission reads and writes its admission record only.
  'src/cli/start.mjs': { effect: { runStart: ['runStart', 'startSellerHost'] }, pure: [] },
  'src/cli/testnet-admission.mjs': { effect: { createTestnetAdmission: ['createTestnetAdmission'] }, pure: [] },
  'src/dacs/abandoned-purchase.mjs': { effect: {}, pure: ['createAbandonedPurchaseState', 'operationStateForAbandonment', 'purchaseStepsEnded', 'createOrderProof', 'provenUnpaid', 'statesUnpaid'] },
  'src/dacs/accounting-reconciliation.mjs': { effect: {  }, pure: ['createAccountingReconciler'] },
  'src/dacs/admission-buyer-reader.mjs': { effect: {}, pure: ['admissionBuyerReader'] },
  // Its signer signs only inside a pass of the guarded effect boundary, with the key's guarded effect role.
  'src/dacs/agent-effect-signer.mjs': { effect: {}, pure: ['agentEffectOperation', 'createAgentEffectSigner'] },
  'src/dacs/answer-body-check.mjs': { effect: {}, pure: ['assertAnswerPurpose', 'assertClosedRefusalBody'] },
  // Constructing it signs nothing; its answers are signed only through the roles it is given: the effect role inside a pass of the
  // guarded effect boundary, and the closed read-only role otherwise. Its returned signAnswer is classified in RETURNED_CLASSIFICATION.
  'src/dacs/answer-signers.mjs': { effect: {}, pure: ['createAnswerSigners'] },
  'src/dacs/authority-reader.mjs': { effect: {}, pure: ['createSellerAuthorityReader', 'currentEnrollment'] },
  'src/dacs/bootstrap-scope.mjs': { effect: {}, pure: ['createBootstrapScopes'] },
  'src/dacs/bounded-call.mjs': { effect: {  }, pure: ['boundedCall', 'isBoundedCallTimeout'] },
  'src/dacs/bounded-reads.mjs': { effect: {  }, pure: ['readFailureCode', 'readRetainedBounded'] },
  'src/dacs/commit-on-signature.mjs': { effect: { signatureCommitmentAnchor: ['signatureCommitmentAnchor'] }, pure: ['commitOnSignatureConfig', 'commitmentBody', 'signedProjectionOfText', 'verifyAgreementCreateAuthorization', 'verifySignatureAgreement'] },
  // The scope of a closed Vet write only marks the caller's own publication; the anchor guards the write.
  'src/dacs/closed-vet-write.mjs': { effect: {}, pure: ['endedVetWrite', 'withClosedVetWrite'] },
  'src/dacs/closed-bootstrap-gate.mjs': { effect: {  }, pure: ['createClosedBootstrapGate'] },
  'src/dacs/compensation-proof.mjs': { effect: {  }, pure: ['classifyAddress', 'compensationProof', 'createContextEffectEvidence'] },
  // The payment evidence refusal shapes a saved error and the buyer's view of it.
  'src/dacs/payment-evidence-refusal.mjs': { effect: {}, pure: ['heldNativeEvidence', 'paymentAnchorError'] },
  // The status command's wait line reads the wallet rows and the seller store; it signs, sends and writes nothing.
  'src/cli/payment-evidence-wait.mjs': { effect: {}, pure: ['withEvidenceWait'] },
  // Reads one saved row for a signature over a Vet address; it signs nothing.
  'src/dacs/vet-signed-history.mjs': { effect: {}, pure: ['maySignAddress'] },
  // Reads the anchor's proof that a delivery evidence write was never signed.
  'src/dacs/delivery-evidence-retry.mjs': { effect: {}, pure: ['unsignedDeliveryEvidence'] },
  // Shapes the refusal kept in the seller's own checkpoint and writes a diagnostic line.
  'src/dacs/payment-evidence-retry.mjs': { effect: {}, pure: ['paymentEvidenceProblem', 'saveAnchorError'] },
  'src/dacs/context-work-registry.mjs': { effect: {  }, pure: ['createContextWorkRegistry'] },
  // Its answer is written only inside a pass of the guarded effect boundary.
  'src/dacs/cosignature-answer.mjs': { effect: {}, pure: ['createCosignatureAnswer'] },
  'src/dacs/deliverable-wallet-journal.mjs': { effect: { createDeliverableWalletJournal: ['guardedCreate'] }, pure: ['deliverableJournalFor'] },
  'src/dacs/delivery-evidence.mjs': { effect: {  }, pure: ['isNativeDeliveryEvidence'] },
  'src/dacs/capability-authority.mjs': { effect: {}, pure: ['admitKitCapabilityAuthority'] },
  'src/dacs/dem-delivery-context-consumer.mjs': { effect: { createDemDeliveryContext: ['createDemDeliveryContext'] }, pure: ['demDeliveryContextConfig', 'demDeliveryContextHost', 'demDeliveryContextUsage', 'demDeliveryContextVetMode', 'isDemDeliveryContextAuthority', 'releaseDemDeliveryContext', 'resolveDemDeliverySellerContext', 'resolveRetainedFinal'] },
  'src/dacs/demos-claims.mjs': { effect: {  }, pure: ['DemosClaimFormatError', 'addressForClaim', 'claimForAddress', 'claimIdentityMatcher', 'decodeSignature', 'isCanonicalEd25519Signature', 'isSmallOrderPublicKey', 'normalizeDemosAddress', 'verifyDemosSignature'] },
  'src/dacs/demos-sr2-adapter.mjs': { effect: {  }, pure: ['DemosSr2Error', 'createDemosSr2Adapter', 'createInMemoryDemosSr2Journal', 'demosSr2TxRef', 'originalReceipt', 'refuseSimulatedReply', 'storedCreateMatches'] },
  'src/dacs/devnet-source.mjs': { effect: {  }, pure: ['isDevnetAgreementTransport', 'isDevnetDemoTransport', 'isDevnetSettlementTransport', 'isQualificationObserverSource', 'readOwnerPrograms'] },
  'src/dacs/effect-boundary.mjs': { effect: { createEffectBoundary: ['effectBoundary'] }, pure: ['effectBoundaryBinding', 'effectPassRemainingMs', 'jobPassContext'] },
  'src/dacs/effect-history.mjs': { effect: {  }, pure: ['createAppendOnlyLanes', 'createEffectHistory', 'initHistory'] },
  // Suspension records are written only by the guarded effect boundary's passes; the store itself signs and sends nothing.
  'src/dacs/operation-suspension.mjs': { effect: {}, pure: ['createOperationSuspensions', 'isOperationId', 'resumeHashOf', 'suspensionState'] },
  // A resume proof is verified and claimed in the proof ledger; nothing is signed or sent. The resume it runs is the anchor's
  // guarded resumeRetained, which the caller passes in.
  'src/dacs/explicit-resume.mjs': { effect: {}, pure: ['carryResumeHeader', 'carryResumeScope', 'createExplicitResume', 'isResumeAction', 'isResumeAnswer', 'refuseResume', 'resumeRequired',
    'resumeRouteKinds', 'resumeRouteOf', 'runExplicitResume'] },
  'src/dacs/resume-proof-ledger.mjs': { effect: {}, pure: ['createResumeProofLedger'] },
  'src/dacs/enrollment-proof.mjs': { effect: {}, pure: ['parseTrustedNodePin', 'verifyEnrollmentAnswer'] },
  'src/dacs/final-command-refusal.mjs': { effect: {}, pure: ['commandNonce', 'isFinalRefusal', 'isFinalRefusalText'] },
  'src/dacs/fixture-anchors.mjs':{ effect: { signAnchorWrite: ['signAnchorWrite'] }, pure: ['anchorWriteMessage', 'canonicalSignature', 'fixtureRef', 'fixtureTxRef', 'fixtureWriteHash', 'verifyFixtureReceipt', 'verifyFixtureRecord', 'writeFixtureAnchor'] },
  'src/dacs/fixture-settlement.mjs': { effect: {  }, pure: ['createFixtureSettlement'] },
  'src/dacs/host-ownership.mjs': { effect: {}, pure: ['createHostOwnership', 'hostStartUnsettled'] },
  'src/dacs/host-start-options.mjs': { effect: {}, pure: ['admitCapabilityNames', 'admitFinalizedCapabilities', 'admitStartOptions', 'connectionIdentityObserver', 'newOrdersUntilOption', 'productionPaymentPairOptionError'] },
  'src/dacs/inline-delivery.mjs': { effect: {}, pure: ['inlineDeliverySizeProblem'] },
  'src/dacs/host-stages.mjs': { effect: {}, pure: ['openSellerStages'] },
  'src/dacs/order-window.mjs': { effect: {}, pure: ['orderReadiness', 'orderWindowOf', 'refuseUnprovenWindow'] },
  'src/dacs/kit-answer-text.mjs': { effect: {}, pure: ['assertKitAnswerText', 'isPaymentOrLaterRoute'] },
  'src/dacs/storage-text.mjs': { effect: {}, pure: ['checkStorageText'] },
  'src/dacs/coded-error.mjs': { effect: {}, pure: ['codedError'] },
  'src/cli/buyers.mjs': { effect: {}, pure: ['runBuyers'] },
  'src/dacs/kit-data-format.mjs': { effect: {  }, pure: ['assertKitDataFormat', 'kitFormatRefusal'] },
  // identityPresentationInput only builds the bytes that the caller's signer signs.
  'src/dacs/listing.mjs': { effect: {  }, pure: ['assertListingFitsStorage', 'assertNoSessionNonce', 'identityPresentationInput', 'isOversizedListingDraft', 'listingDraftTerms', 'attachIdentityPresentation', 'attachListingSignature', 'buildListingDraft', 'buildUnsignedIdentityBundle', 'canonicalize', 'contentHash', 'identityBundleAtSignedSize', 'isReportableTitle', 'listingSigningMessage', 'logicalListingAddress', 'normalizeDemAmount', 'purchaseSupport', 'signedListingBytes', 'utf8', 'validateListing', 'verifyComponent', 'rebuildListingDraft', 'storedListingMessage', 'draftFromTerms'] },
  'src/dacs/native-dem-delivery-consumer.mjs': { effect: { submitNativeDemDelivery: ['submitNativeDemDelivery'], createNativeDemDeliveryCapability: ['createNativeDemDeliveryCapability'] }, pure: ['deadRefusedCreate', 'hasGuardedNativeDemDelivery', 'isDeadRefusedCreate', 'isProvenUnsignedAbsence', 'mayPublishAgain', 'nativeDemDeliveryConfig', 'nativeDemDeliverySubmitsOf', 'provenUnsignedAbsence', 'readNativeDemDelivery', 'reconcileNativeDemDelivery', 'verifyNativeDemDeliveryReceipt'] },
  'src/dacs/native-observation-evidence.mjs': { effect: {  }, pure: ['reportNativeRefusal', 'withNativeObservationEvidence'] },
  'src/dacs/native-payment-evidence-consumer.mjs': { effect: { createNativePaymentEvidenceConsumer: ['createNativePaymentEvidenceConsumer'] }, pure: ['checkNativePaymentEvidence', 'nativeEvidenceReadOutcome', 'nativePaymentEvidenceConfig', 'observedTransferMatches', 'usesNativePaymentEvidence'] },
  'src/dacs/payment-attempts.mjs': { effect: {}, pure: ['bindPaymentAttempts', 'endExitedPaymentAttempt', 'recordPaymentAttempt'] },
  'src/dacs/payment-evidence-signed-create.mjs': { effect: {}, pure: ['heldDebitOs', 'nonceOf', 'object', 'signedCreateProblem'] },
  'src/dacs/payment-evidence-wallet-journal.mjs': { effect: { createPaymentEvidenceWalletJournal: ['anchorEvidence', 'reconcilePaymentEvidence', 'ensureEvidence'], createSignedCreateJournal: ['anchorEvidence', 'reconcilePaymentEvidence', 'ensureEvidence', 'guardedCreate'] }, pure: ['evidenceResendCheck', 'isPaymentEvidenceWalletJournalPair', 'paymentEvidenceWalletJournalOf'] },
  // The first paid report is kept in the seller's own session record; nothing is signed or sent.
  'src/dacs/paid-report.mjs': { effect: {}, pure: ['paidReport', 'rejectDraft'] },
  'src/cli/talk-approvals.mjs': { effect: {}, pure: ['requestTalkAction', 'talkReport'] },
  'src/cli/talk-requests.mjs': { effect: {}, pure: ['outdatedTalkActions', 'parseTalkAction', 'pendingTalkAction', 'publishTalkAction', 'readStop', 'stopRequested'] },
  'src/dacs/negotiation/clock.mjs': { effect: {}, pure: ['clockTime', 'entryEnd', 'inTime', 'jobTime', 'safeTime', 'schedule', 'sellerWindow', 'time', 'withinWindow'] },
  'src/dacs/negotiation/commitment-checks.mjs': { effect: {}, pure: ['buildFinalizedSession', 'buildRfqCommitmentPhase', 'buildRfqCommitmentResponse', 'buildRfqNegotiatePhase', 'checkCommitmentClock', 'checkCommitmentPublishGates', 'classifyCommitmentLookup', 'rfqSellerReceiptOf'] },
  'src/dacs/negotiation/commitment.mjs': { effect: {}, pure: ['createTalkCommitment'] },
  'src/dacs/negotiation/agreement-view.mjs': { effect: {}, pure: ['agreementView', 'overSavedTalk'] },
  'src/dacs/negotiation/commitment-ports.mjs': { effect: {}, pure: ['openTalkCommitment'] },
  'src/dacs/negotiation/delivery-checks.mjs': { effect: {}, pure: ['checkCommitmentChainBinding', 'checkStopForPaidDelivery'] },
  'src/dacs/negotiation/range-payment.mjs': { effect: {}, pure: ['createRangePaymentCheck', 'isRangeOrder'] },
  'src/dacs/negotiation/private-delivery.mjs': { effect: {}, pure: ['buildTalkDeliverableReport', 'buildTalkDeliveryBinding', 'createPrivateDeal', 'publicDeliveryProblem'] },
  'src/dacs/negotiation/order.mjs': { effect: {}, pure: ['buildFourHooks', 'checkClosureEligibility', 'classifyInput', 'evaluateProposalSkew', 'highestProcessedOf', 'numberFloorOf', 'openChannelSeed', 'parseTurnPacket', 'recordContradiction', 'recordProcessed', 'turnMessageHash'] },
  'src/dacs/negotiation/purchase-checks.mjs': { effect: {}, pure: ['buildAdoptedSessionPatch', 'buildSessionRecord', 'checkSellerEnds', 'classifyCommitCutoff', 'hasRequiredPublishState', 'matchesPointer', 'proposalArrivalOf', 'talkBlocker', 'validateBoundResult', 'validateCapabilityRow', 'validateCommitmentRequest'] },
  'src/dacs/negotiation/purchase.mjs': { effect: {}, pure: ['createTalkPurchase'] },
  'src/dacs/negotiation/closed-deal.mjs': { effect: {}, pure: ['acceptedPresentation', 'awaitsRequest', 'createClosedDeal'] },
  // The kept Agreement of a talk is the agent's own session record. Nothing is signed or sent.
  'src/dacs/seller-range-record.mjs': { effect: {}, pure: ['createRangeRecord'] },
  'src/dacs/negotiation/recovery-checks.mjs': { effect: {}, pure: ['canPruneEntrySecret', 'classifyDurablePoint', 'classifyRepeatedProposal', 'detectPreClosureBlocker', 'findTimelyProof', 'orderStaged', 'repairMarkers', 'validateSavedPair'] },
  'src/dacs/negotiation/recovery.mjs': { effect: { recoverTalkJob: ['talkRecovery'] }, pure: [] },
  'src/dacs/negotiation/scheduler.mjs': { effect: {}, pure: ['createTalkScheduler'] },
  'src/dacs/negotiation.mjs': { effect: {}, pure: ['createSellerTalk'] },
  'src/dacs/negotiation/loop.mjs': { effect: { runTalks: ['talkLoop'] }, pure: [] },
  'src/dacs/negotiation/worker.mjs': { effect: { runTalks: ['talkLoop'] }, pure: ['createTalkWorker'] },
  'src/dacs/negotiation/wait-end.mjs': { effect: {}, pure: ['isAbortPacket', 'nextStep', 'owedItems', 'ownTurnLimit', 'pendingTurnsOf', 'stopDeadline', 'timelyProof', 'waitEnd'] },
  'src/dacs/negotiation/proven-end.mjs': { effect: {}, pure: ['provenEnd'] },
  'src/dacs/negotiation/last-receipt.mjs': { effect: {}, pure: ['lastReceipt', 'lastStop'] },
  'src/dacs/negotiation/talked-readback.mjs': { effect: {}, pure: ['insideTalkedReadback', 'withTalkedReadback'] },
  'src/dacs/negotiation/store.mjs': { effect: {}, pure: ['advances', 'createTalkStore', 'readTalkSnapshot', 'validTalk'] },
  'src/dacs/negotiation/talk-schema.mjs': { effect: {}, pure: [
    'bindingAdvances', 'hasLaterFacts', 'hasOpeningValue', 'hasSignedOpening', 'intentAdvances', 'needsDecision', 'savedProposal', 'savedTalkShape',
    'submissionsAdvance', 'validSecrets', 'validTalkShape',
  ] },
  'src/dacs/negotiation/snapshot.mjs': { effect: {}, pure: ['savedLifecycle', 'snapshotFile'] },
  'src/dacs/negotiation/view.mjs': { effect: {}, pure: ['question', 'talkView'] },
  'src/dacs/negotiation/decisions.mjs': { effect: { review: ['talkDecision'], sendAnswer: ['talkDecision'], sendStop: ['talkDecision'] }, pure: ['mayCosign', 'maySignAnswer'] },
  'src/dacs/negotiation/policy.mjs': { effect: {}, pure: ['acceptedOffer', 'acceptedOpening', 'checkSellerOpening', 'checkTurn', 'isOpenQuestion', 'offerReview', 'sentence'] },
  'src/dacs/negotiation/admission.mjs': { effect: {}, pure: ['admissionFor', 'withLaterFacts'] },
  'src/dacs/negotiation/check-ports.mjs': { effect: {}, pure: ['createTalkCheckPorts'] },
  'src/dacs/negotiation/host.mjs': { effect: {}, pure: ['sellerNegotiation', 'openSellerNegotiation'] },
  'src/dacs/negotiation/first-request.mjs': { effect: {}, pure: ['createFirstRequest'] },
  'src/dacs/negotiation/answering.mjs': { effect: {}, pure: ['createTalkAnswers'] },
  // Checks saved records and signatures. It signs, sends and saves nothing.
  'src/dacs/negotiation/agreement-step.mjs': { effect: {}, pure: ['agreementTalk', 'createAgreementReader', 'endEvidence', 'signedByClaim', 'verifyAgreementContribution', 'verifySavedAgreement'] },
  'src/dacs/negotiation/connection.mjs': { effect: {}, pure: ['contextOf', 'createTalkConnection', 'followStore', 'hash', 'keyOf', 'member', 'signatureOf'] },
  'src/dacs/negotiation/authority.mjs': { effect: {}, pure: ['createSellerAuthority'] },
  // Building the two readers reads nothing; see RETURNED_CLASSIFICATION.
  'src/dacs/negotiation/place-ports.mjs': { effect: {}, pure: ['createTalkPlacePorts'] },
  'src/dacs/negotiation/entry.mjs': { effect: { handleEntry: ['reserveCoordinated', 'effectBoundary'], runEntry: ['effectBoundary'] }, pure: ['admitEntry'] },
  'src/dacs/negotiation/signing-target.mjs': { effect: {}, pure: ['signingTarget'] },
  'src/dacs/negotiation/reservations.mjs': { effect: {}, pure: ['createTalkReservations'] },
  'src/dacs/seller-range-scope.mjs': { effect: {}, pure: ['matchesRange', 'rangeEndAllowed', 'sellerRangeEnd', 'sellerRangeScope'] },
  'src/dacs/seller-range-rows.mjs': { effect: {}, pure: ['rangeChallengeFits', 'scopedRowReader'] },
  'src/dacs/seller-entry-command.mjs': { effect: {}, pure: ['assertEntryRow', 'replayEntry'] },
  'src/dacs/seller-command-sql.mjs': { effect: {}, pure: ['requireAbortedContext'] },
  // runEntry calls the talk host's entry, which reaches what handleEntry reaches.
  'src/dacs/negotiation/http-steps.mjs': { effect: { runEntry: ['reserveCoordinated', 'effectBoundary'] }, pure: ['dealOutcome'] },
  // startTalk only starts the guarded runtime of openSellerNegotiation; see RETURNED_CLASSIFICATION.
  'src/dacs/negotiation/host-parts.mjs': { effect: {}, pure: ['hostCommandRows', 'hostTalkParts', 'startTalk'] },
  // The admission check and the marker of a kept Deliverable CREATE read and write journal rows; they sign and send nothing.
  'src/dacs/payment-create-admission.mjs': { effect: {}, pure: ['createPaymentAdmissions'] },
  'src/dacs/payment-create-markers.mjs': { effect: {}, pure: ['admittedScope', 'assertMarkerBound', 'createPaymentCreateMarkers', 'refusedBeforeSend', 'unresolvedSend'] },
  // The operator's records of payments to check are private files; they sign and send nothing.
  'src/dacs/payments-to-check.mjs': { effect: {}, pure: ['parsePaymentsToCheck', 'recordPaymentToCheck', 'removePaymentsToCheck', 'reviewMissingDeliveries'] },
  'src/dacs/request-text.mjs': { effect: {  }, pure: ['checkRequestText', 'savedSessionBytes'] },
  // How a payment command is answered while its payment runs: it runs the Base route and the answer writer it is given.
  'src/dacs/seller-payment-dispatch.mjs': { effect: {}, pure: ['DispatchedAnswer', 'createPaymentDispatch', 'isPaymentInProgress', 'paymentProgress', 'rebuiltEarlyAnswer', 'sameEarlyAnswer', 'savedPaymentOutcome'] },
  // The seller's own finish of open payments: it runs the handler's payment route and the agent's recovery it is given.
  // The price rules and the Unicode check only judge the values they are given; no shipped module imports the price rules yet.
  'src/dacs/negotiation-rules.mjs': { effect: {}, pure: ['answerOffer', 'checkAnswer'] },
  'src/dacs/nfc.mjs': { effect: {}, pure: ['isNfc'] },
  // A saved, finished delivery is only compared with its saved receipts.
  'src/dacs/released-payment.mjs': { effect: {}, pure: ['releasedDelivery'] },
  'src/dacs/payment-phase.mjs': { effect: {}, pure: ['missingDeliveryRecords', 'paymentPhase', 'owesPaymentEvidence', 'hasEveryPaymentRecord', 'deliverThenRecord', 'watchDelivery', 'deliverySaved', 'pendingDelivery', 'retainedPaymentStore'] },
  'src/dacs/seller-open-payments.mjs': { effect: {}, pure: ['createOpenPaymentPass'] },
  'src/dacs/seller-unsigned-step.mjs': { effect: {}, pure: ['isEvidenceMissing', 'readUnsignedStep'] },
  // A payment's private admission only runs the work it is given, under a context the journal reads.
  'src/dacs/seller-payment-resume.mjs': { effect: {}, pure: ['deliveryCheck', 'deliveryCheckRefused', 'withDeliveryCheck', 'paymentScopeRefused', 'readDelegatedPaymentCreate', 'readPaymentCreateAdmission', 'withDelegatedPaymentCreate', 'withDirectPaymentCreate'] },
  // The turns of payment claims at the operator only run the work they are given.
  'src/dacs/payment-ask-turns.mjs': { effect: {}, pure: ['askInTurn', 'createPaymentAskTurns', 'keptBytesAskWindow'] },
  'src/dacs/confirmation-wait.mjs': { effect: {}, pure: ['confirmationTiming', 'confirmationWait', 'evidenceConfirmation'] },
  'src/dacs/payment-record-wait.mjs': { effect: {}, pure: ['watchPaymentRecord'] },
  // The factory builds the journal helpers. Their write paths are classified on the returned capability.
  'src/dacs/payment-evidence-replacements.mjs': { effect: {}, pure: ['createReplacements', 'neverExecutedAnswer', 'neverExecutedFate'] },
  'src/dacs/payment-evidence-pass.mjs': { effect: { createPaymentEvidencePass: ['paymentEvidence.approveAhead', 'paymentEvidence.signCreate', 'paymentEvidence.approveSendAhead', 'paymentEvidence.broadcast'] }, pure: [] },
  'src/dacs/process-lease.mjs': { effect: {  }, pure: ['ProcessLeaseError', 'leaseFile', 'leaseHolderState', 'leaseState', 'takeLease'] },
  'src/dacs/public-signed-creates.mjs': { effect: {  }, pure: ['publicSignedCreatesFor'] },
  'src/dacs/purchase-protocol.mjs': { effect: {  }, pure: ['agreementInput', 'agreementTerms', 'assembleBundleCopies', 'bundleAddress', 'bundleSession', 'bundleSigningPlan', 'claimPublicKeyRaw', 'commitmentReader', 'commitmentSession', 'commitmentVerifier', 'contributionVerifier', 'deliverableAddress', 'deliveryEvidenceAddress', 'finalityCommitmentAddress', 'fixedPriceAgreementLogicalAddress', 'listingPin', 'paymentEvidenceAddress', 'plainJson', 'protocolSupport', 'verifyAnchoredCopy', 'verifyDelivery', 'verifyPaymentEvidence', 'vetNotPerformedRef'] },
  'src/dacs/rail-authority.mjs': { effect: {  }, pure: ['intakeRailDefinition', 'railAuthorityConfig', 'validateSellerListing'] },
  'src/dacs/receipt-fee-ceilings.mjs': { effect: {}, pure: ['receiptFeeCeilingsConfig'] },
  // Name the running request for the readers that share its chain check; none of them reads, signs or sends.
  'src/dacs/request-chain-check.mjs': { effect: {}, pure: ['asOneRequest', 'identityForRequest', 'requestChainCheck'] },
  'src/dacs/revocation-absence-proof.mjs': { effect: {}, pure: ['verifyRevocationMarkerProof'] },
  'src/dacs/revocation-proof-encoding.mjs': { effect: {}, pure: ['nodeCanonicalJson', 'nodeJcs'] },
  'src/dacs/revocation-proof-storage.mjs': { effect: {}, pure: ['verifyRevocationStorage'] },
  'src/dacs/seller-agent.mjs': { effect: { createSellerAgent: ['createSellerAgent'] }, pure: ['LatePaymentRefusal', 'SellerAgentError', 'assertDeliverableChecked', 'buildReport', 'canonicalSignature', 'clearUnsignedCommitmentMark', 'isFinalPaymentAnswer', 'isPendingPaymentAnswer', 'paymentInfoFromSession', 'paymentTxHash', 'proposalTimeProblem', 'receiptFeeCeilingsConfig', 'transportOutcome', 'verifyAgreementAgainstMutual'] },
  // Its returned entry calls the admission transaction's guarded compensate; see RETURNED_CLASSIFICATION.
  'src/dacs/operator-abort.mjs': { effect: {}, pure: ['createOperatorAbort'] },
  // Only the supplied finish port signs or writes. The returned end methods reach guarded compensation.
  'src/dacs/unpaid-reservation.mjs': { effect: {}, pure: ['createCheckEnd', 'createSellerVetRowState', 'createUnpaidReservation', 'createVetAddressEvidence', 'recoverSellerVetAtStartup', 'sellerPaymentFacts', 'settledWithoutContext'] },
  'src/dacs/buyer-credential-read.mjs': { effect: {}, pure: ['buyerDecisionPorts', 'buyerReadOptions', 'freshBuyerDecision', 'readBuyerCheck', 'saveBuyerCheck', 'timedRequirement'] },
  'src/dacs/seller-directed-vet.mjs': { effect: { createSellerDirectedVet: ['sellerDirectedVet'] }, pure: [] },
  'src/dacs/seller-admission-transaction.mjs': { effect: { createContextAdmissionTransaction: ['begin', 'runningCheck', 'reserveContext', 'complete', 'compensate', 'recheckBuyer'] }, pure: ['admissionCleanupRead', 'admissionRecordReader', 'admissionTransactionInternals', 'admissionVetRowReader', 'assertAdmissionJobLease', 'evidenceProof', 'storedCause'] },
  // sellerPairReader only looks up the bound provider's reader; the reader it hands out has its own row.
  'src/dacs/two-sided-host.mjs': { effect: { wireTwoSidedHost: ['twoSidedHost.readVetPair'] }, pure: ['bindSellerProvider', 'endedVetWrite', 'sellerPairReader', 'sellerPolicyDigest'] },
  'src/dacs/two-sided-release.mjs': { effect: {}, pure: ['approvedSellerRelease', 'assertOneVetMode', 'assertTwoSidedStart', 'sellerNetworkRelease'] },
  'src/dacs/two-sided-start-error.mjs': { effect: {}, pure: ['TwoSidedStartError'] },
  'src/dacs/own-list-store.mjs': { effect: {}, pure: ['createOwnListStore'] },
  'src/dacs/seller-presentation.mjs': { effect: {}, pure: ['attemptBuyerAnswer', 'buyerBundleMayLeave', 'challengeOfRow', 'checkAnswer', 'createRefusedMessageLimit', 'prepareSellerAnswer'] },
  'src/dacs/seller-challenge-ledger.mjs': { effect: { createSellerChallengeLedger: ['issue'] }, pure: ['twoSidedChallenge'] },
  'src/dacs/seller-completion-records.mjs': { effect: {  }, pure: ['createCompletionRecords'] },
  // The custody signs only through its returned handle's guarded signer.
  'src/dacs/seller-delegated-keys.mjs': { effect: {}, pure: ['copyDelegatedKey', 'openDelegatedCustody', 'sellerDelegatedKeyInternals', 'sellerDelegatedKeyProbe', 'sellerSessionStore', 'validateDelegatedSessions'] },
  'src/dacs/seller-delegated-capabilities.mjs': { effect: {}, pure: ['delegatedCommandRoutes', 'sellerCapabilityStore'] },
  // A session answer is signed only by the read-only role of the wire its caller passes in.
  'src/dacs/seller-replies.mjs': { effect: {}, pure: ['bindSellerReplies', 'createSellerReplies'] },
  'src/dacs/seller-session-answer.mjs': { effect: {}, pure: ['completeSessionAnswer', 'signSessionAnswer'] },
  'src/dacs/seller-request-places.mjs': { effect: {}, pure: ['createJobLook', 'createRequestPlaces'] },
  // The session routes write only the session store's rows and sign only through completeSessionAnswer's read-only role.
  'src/dacs/seller-delegated-sessions.mjs': { effect: {}, pure: ['createDelegatedSessionRoutes'] },
  // The command mount is built inside the guarded HTTP handler, from the handler's own wire, agent and routes.
  'src/dacs/seller-delegated-commands.mjs': { effect: {}, pure: ['carryReplayOnly', 'createDelegatedCommands'] },
  'src/dacs/seller-delegated-payment-rows.mjs': { effect: {}, pure: ['exactKeys', 'isPlainObject', 'paymentRows', 'pendingPaymentId', 'refuse', 'resumeKeys', 'scopeRefused', 'storedAnswer', 'suspends', 'uncertain'] },
  // Building the delegated command reads and signs nothing; it runs inside the guarded HTTP handler.
  'src/dacs/seller-delegated-command.mjs': { effect: {}, pure: ['createDelegatedCommand', 'keptPaymentCommands', 'mergedCommandRows', 'withSignedCreateTexts'] },
  // Building the proof signs nothing; its returned signer reaches the custody handle's guarded signature.
  'src/dacs/seller-endpoint-proof.mjs': { effect: {}, pure: ['createSellerEndpointProof', 'ownListingDecision'] },
  // Building the context command rows reads nothing; their handlers run the Base context routes through the command mount.
  'src/dacs/seller-delegated-context.mjs': { effect: {}, pure: ['createContextCommandRows'] },
  // Building the effect command rows reads nothing; their handlers run the Base effect routes through the command mount.
  'src/dacs/seller-effect-rows.mjs': { effect: {}, pure: ['createEffectCommandRows'] },  'src/dacs/seller-context-attempt.mjs': { effect: {  }, pure: ['createContextAttempt'] },
  'src/dacs/seller-context-continuation.mjs': { effect: {  }, pure: ['createAcceptedContinuation', 'createContextOutcomeRevalidation', 'createContinuationCheck'] },
  'src/dacs/seller-context-recovery.mjs': { effect: {  }, pure: ['resumeContext'] },
  // A context check continued after a restart: it reads the seller's own rows and renews the attempt in the request journal.
  'src/dacs/seller-context-restart.mjs': { effect: {}, pure: ['createContextRestart', 'savedContextDecision'] },
  'src/dacs/seller-context-route.mjs': { effect: {  }, pure: ['bundleAuthentic', 'completedContextOutcome', 'contextOperationView', 'contextSupport', 'createSellerContextRecords', 'createSellerContextRoute',
    'createWireSellerContextRoute', 'savedEvaluationFor', 'scopeTermsProblem'] },
  'src/dacs/seller-durable-state.mjs': { effect: { createSellerDurableState: ['signOnce', 'anchor'] }, pure: ['SellerRecoveryError', 'bindCommitmentExpiry', 'sellerRecordReader'] },
  // The held places of orders that never began are judged from the stores alone.
  'src/dacs/unstarted-reservations.mjs': { effect: {}, pure: ['bindReconciledJournal', 'closedUnstartedContext', 'unstartedOnly'] },
  // The line of a closed unpaid order is written and read in the store alone.
  'src/dacs/refused-payment-reports.mjs': { effect: {}, pure: ['archivedReports', 'openLateReports', 'paymentReports', 'recordLateAbsence', 'recordLateRefusal', 'recordPaymentRefusal', 'requestNonceKey', 'savedTwoSided', 'startLateReport'] },
  'src/dacs/unpaid-order-line.mjs': { effect: {}, pure: ['closeUnpaidOrderWithin', 'lineCompleted', 'lineKeeps', 'lineRequests', 'requestsOf', 'retiredReports', 'retiredRequests'] },
  'src/dacs/seller-effect-routes.mjs': { effect: {  }, pure: ['createSellerEffectRoutes'] },
  // The seller client's error classes and cause codes only describe a failure.
  'src/dacs/seller-client-failures.mjs': { effect: {}, pure: ['SellerRefusedError', 'SellerTlsUnusableError', 'SellerUnavailableError', 'failureCause', 'sellerFailureAttempt', 'sellerFailureCause'] },
  'src/dacs/seller-http.mjs': { effect: { createSellerHttpHandler: ['createSellerHttpHandler'], createSellerAgentClient: ['createSellerAgentClient'] }, pure: ['SellerRefusedError', 'SellerTlsUnusableError', 'SellerUnavailableError', 'createCompletedOutcomeReader', 'createOrdinaryCompletionPort', 'endWireAttempt', 'loopbackSocket', 'refusalMessage', 'sellerFailureAttempt', 'sellerFailureCause'] },
  'src/dacs/seller-obsolete-store-tables.mjs': { effect: {  }, pure: ['dropEmptyObsoleteTables'] },
  'src/dacs/seller-planned-agreement.mjs': { effect: {  }, pure: ['createPlannedAgreementReader', 'plannedStateRecords'] },
  'src/dacs/seller-proposal-time.mjs': { effect: {  }, pure: ['proposalTimeProblem'] },
  'src/dacs/seller-purchase-capacity.mjs': { effect: {  }, pure: ['createPurchaseCapacity', 'ownsPurchaseCapacity', 'unspent'] },
  'src/dacs/seller-start.mjs': { effect: {}, pure: ['checkSellerStart', 'checkStoredOrders', 'hasCommitmentWork', 'matchesProfileMark'] },
  'src/dacs/seller-start-share.mjs': { effect: {}, pure: ['createStartShare'] },
  'src/dacs/seller-reservation-accounting.mjs': { effect: { createReservationAccounting: ['reserveAccounted'], createReservationCoordinator: ['reserveCoordinated'] }, pure: ['createLiveAttemptGate', 'requestNonceKey'] },
  // The saved opening request and the payment records are only read and judged; the profile gate and the readers are passed in.
  'src/dacs/seller-saved-request.mjs': { effect: {}, pure: ['checkPreCommitmentGate', 'extractOpeningRequest', 'formatProfileJobHeldAnswer', 'heldJobRefusal', 'isHex64', 'readSavedRequestFromDb',
    'readSellerPaymentRecords', 'readSellerProfileFacts', 'refuseHeldJob', 'savedRequestFor', 'validateSavedRequest'] },
  'src/dacs/seller-transport-auth.mjs': { effect: {  }, pure: ['SellerTransportError', 'createSellerTransportStore', 'pinValid', 'readSellerSessionState', 'retainedReservationRead', 'sellerContextChallengeScope', 'sellerContextScopeHash', 'sellerStoreInternals', 'validateBody'] },
  // The listener checks only read the configured address.
  'src/host-listener.mjs': { effect: {}, pure: ['admitListener', 'vetAddressEvidence'] },
  // The saved rows of a context admission are only read and judged.
  'src/dacs/seller-admission-records.mjs': { effect: {}, pure: ['admissionRecordReader', 'admissionVetRowReader', 'boundedWork', 'bundlePresenter', 'contextOutcomeClass', 'evidenceProof', 'isFinalContextRefusal', 'isRefusal', 'readAdmissionRow', 'refusalOf', 'storedCause'] },
  // The route table names the agent call of each route; the handler makes that call under its own guard.
  'src/dacs/seller-http-routes.mjs': { effect: {}, pure: ['cachedCosignature', 'capacityClassOf', 'routeEvidence'] },
  // The holder of the saved state is only read, or its lease opened.
  'src/dacs/seller-state-file.mjs': { effect: {}, pure: ['checkStateFileAfterRefusal', 'namedEntries'] },
  'src/dacs/seller-state-holder.mjs': { effect: {}, pure: ['SellerRecoveryError', 'fail', 'holderState', 'releaseRefusal', 'takeLease'] },
  // The checks of a transport request only read it.
  'src/dacs/seller-transport-body.mjs': { effect: {}, pure: ['SellerTransportError', 'exact', 'fail', 'isHash', 'pinValid', 'readSellerSessionState', 'record', 'requestIdentity', 'requireJobId', 'sellerContextChallengeScope', 'sellerContextScopeHash', 'uint', 'validateBody'] },
  // The store file is opened for the store alone.
  'src/dacs/seller-transport-file.mjs': { effect: {}, pure: ['holdDamagedOrders', 'openTransportDatabase'] },
  // The store's saved rows are only read and judged.
  'src/dacs/seller-transport-reads.mjs': { effect: {}, pure: ['boundFinal', 'createLedgerSources', 'createOrderReads', 'createReclaimPlans', 'orderKindOf'] },
  // The Vet ports only read credentials and records.
  'src/dacs/two-sided-vet-ports.mjs': { effect: {}, pure: ['count', 'credentialPorts', 'decisionRows', 'ownLinks', 'walkReader'] },
  'src/dacs/seller-wire-requests.mjs': { effect: {  }, pure: ['createWireContext', 'openWireRequest', 'wireAuthenticator'] },
  'src/dacs/session-admission.mjs': { effect: {  }, pure: ['hasPresenceOnlyClaim', 'identityPresentationValid', 'isOrchestratorVetMode', 'listingRevocationProblem', 'ordinaryOrder', 'readAdmissionCapability', 'sellerBundleProblem', 'sellerRecordVerifier', 'sellerSessionPresentationProblem', 'sessionAdmissionConfig', 'sessionAdmissionProblem', 'twoSidedProfile', 'vetAnchorReceiptProblem', 'vetRecordBinding', 'vetRecordProblem'] },
  'src/dacs/signing-gate-bind.mjs': { effect: {  }, pure: ['bindWhenNoSigningGate'] },
  'src/dacs/sr2-live-identity.mjs': { effect: {}, pure: ['liveExpectedIdentity', 'sameSharedTuple'] },
  'src/dacs/signature-domain.mjs': { effect: {  }, pure: ['assertNoCallerSignatureDomain', 'createSignatureDomainLatch', 'hasSignatureDomainActivationHeight', 'inSignatureDomainPoolGrace', 'sameSignatureDomain', 'savedSignatureDomain', 'signatureDomainFromNetworkInfo', 'signatureDomainFromSavedRecord', 'transactionSignatureMessage'] },
  'src/dacs/storage-create-history.mjs': { effect: {}, pure: ['findStorageCreateHash'] },
  'src/dacs/transaction-signature.mjs': { effect: {  }, pure: ['verifyTransactionSignature'] },
  'src/dacs/wallet-transactions.mjs': { effect: {  }, pure: ['assertStorageJsonDepth', 'buildStorageProgramCreatePayload', 'deriveStorageAddress'] },
  'src/devnet-demo/agreement-context.mjs': { effect: { createDevnetDemoAgreementContextProvider: ['createDevnetDemoAgreementContextProvider'],
    runSellerCounterpartyFlow: ['agreementContextProvider.resolveBuyer'], waitForCounterpartyRecord: ['agreementContextProvider.resolveBuyer'] }, pure: ['directedPairReader', 'resumableTwoSided'] },
  // The proof that an Agreement can no longer be included only asks the node for blocks and transaction states.
  'src/devnet-demo/agreement-exclusion.mjs': { effect: {}, pure: ['agreementExclusion'] },
  'src/devnet-demo/approval-ledger-append.mjs': { effect: {  }, pure: ['appendApprovalLedgerLine', 'assertApprovalLedgerDirectoryCreatable', 'syncApprovalLedger'] },
  'src/devnet-demo/approval-hold.mjs': { effect: {  }, pure: ['assertNotStoppedNow', 'createApprovalHold', 'endApprovalHold', 'takeApprovalHold'] },
  'src/devnet-demo/artifact-create-release.mjs': { effect: {}, pure: ['endedByNumber', 'fail', 'holdIfNonceUsed', 'nonceAnswer', 'readAccountNonce', 'released', 'requireReplacementNumber', 'requireStillReleased'] },
  'src/devnet-demo/artifact-anchor.mjs': { effect: { createDevnetDemoArtifactAnchor: ['publish'] }, pure: ['refusedBeforeRegister'] },
  'src/devnet-demo/create-end-proof.mjs': { effect: {}, pure: ['proveCreateEnded'] },
  'src/dacs/delegated-answer.mjs': { effect: {}, pure: ['matchesCommandAnswer', 'matchesCommandRefusal', 'wireRefusalCheck'] },
  'src/dacs/stored-payment-suspension.mjs': { effect: {}, pure: ['checkStoredSuspension', 'storedPaymentSuspension'] },
  'src/devnet-demo/prior-source-proofs.mjs': { effect: {}, pure: ['reviewPriorWrites'] },
  'src/devnet-demo/artifact-publication-input.mjs': { effect: {}, pure: ['artifactValid', 'deliveryBindingValid', 'isDirectedVetMode', 'publicationScope', 'restampedOnly'] },
  'src/devnet-demo/withheld-vet.mjs': { effect: {}, pure: ['closeWithheldVet', 'provenWithheldVet'] },
  'src/devnet-demo/artifact-projection-check.mjs': { effect: {}, pure: ['createAnchorProjectionChecker', 'indexKeptSignatureDomains', 'keptCreates', 'projectionContentText', 'projectionShapeAdmitted', 'projectionWithinBudget', 'receiptBlockNumber', 'savedSignatureDomainEntries', 'sdkSignedCandidate'] },
  'src/devnet-demo/wallet-lane-hold.mjs': { effect: {}, pure: ['artifactRowSuppression', 'blockingSourceRows', 'expiredCommitment', 'findHeldWrite', 'isBlockingWalletLaneRow', 'isFreeTransportRow', 'isProvenOnChainFailure', 'isReleasedRow', 'isWithheldTransportRow', 'retiredVet'] },
  'src/devnet-demo/publication-snapshot.mjs': { effect: {}, pure: ['broadcastRejected', 'publicationSnapshot'] },
  'src/devnet-demo/retained-resume.mjs': { effect: { resumeRetainedCreate: ['resumeRetained'] }, pure: ['approvalsOf', 'assertApprovedCreate', 'refusedBeforeRegister', 'retainedApprovalIncluded', 'unsignedProofOf', 'withheldCreatesOf'] },
  // The resumeRetained caller admits the operation before reserveConfirmation writes the attempt to the journal.
  'src/devnet-demo/job-create-continuation.mjs': { effect: { continueJobCreate: ['resumeRetained'], reserveConfirmation: ['resumeRetained'] }, pure: ['canContinueCreate', 'checkReleasedApproval', 'checkedContinuation', 'confirmationDue', 'continuationProjection', 'continuingPayment', 'heldConfirmation', 'resumeSupersededOriginal', 'retainedJobCreate', 'unsentDeliverableHash'] },
  'src/devnet-demo/kept-unsent-number.mjs': { effect: {}, pure: ['reconcileUnsentNumber', 'unsentUntilBlock'] },
  'src/devnet-demo/retained-create-recovery.mjs': { effect: {}, pure: ['createRetainedCreateRecovery', 'recoveryKeyOf', 'untriedReason', 'replacementIdOf', 'operationOf', 'askedOf', 'signedCreateOf', 'signedHashOf', 'unanswered', 'answered', 'keyMayHaveSigned', 'unansweredHold', 'endUnanswered'] },
  'src/devnet-demo/saved-replacement.mjs': { effect: {}, pure: ['assertSavedWrite', 'savedReplacementAnswer', 'savedReplacementInput', 'savedWriteTime', 'signedReplacementReason'] },
  'src/devnet-demo/buyer-access.mjs': { effect: {  }, pure: ['createOperatorBuyerAccess', 'keepPaidJobs', 'operatorBuyerAccessConfig'] },
  'src/devnet-demo/connection-authority.mjs': { effect: {}, pure: ['createConnectionAuthorityReader'] },
  // The operation scope only carries the caller's checks; running them signs and sends nothing.
  'src/devnet-demo/create-operation.mjs': { effect: {}, pure: ['currentCreateOperation', 'runAheadApproval', 'runAheadOperation', 'runCreateOperation', 'runWithAskLimit'] },
  'src/devnet-demo/create-pass.mjs': { effect: { createSellerCreatePass: ['effectBoundary'], lateSellerCreatePass: ['effectBoundary'] }, pure: ['currentAuthorizationFor', 'isSellerCreatePass'] },
  'src/devnet-demo/deliverable.mjs': { effect: {  }, pure: ['createDevnetPurchasedReportProducer', 'isDevnetPurchasedReport', 'purchasedReportSize'] },
  // Node qualification reads the host's deployment evidence, the packaged signed record and the node; it signs and sends nothing.
  'src/devnet-demo/deployment-qualification.mjs': { effect: {  }, pure: ['assertQualifiedDeployment', 'assertReleaseQualification', 'createVerifiedDeploymentEvidenceReader',
    'lastNewOrderAt', 'packagedDeploymentRecordEnd', 'readOrderDeployment', 'readPackagedDeploymentRecord', 'readQualificationObservation'] },
  'src/devnet-demo/deployment-record-verifier.mjs': { effect: {  }, pure: ['deploymentEvidenceProblem', 'verifyDeploymentRecord'] },
  'src/devnet-demo/doctor-node.mjs': { effect: {}, pure: ['openDoctorNode', 'readSellerBalance'] },
  'src/devnet-demo/closing-build.mjs': { effect: {}, pure: ['canReplaceClosingBuild', 'needsReplacement', 'savedOn', 'withoutBuild'] },
  // checkChainRoute reads the proof connection or asks its owner to verify the route. Neither path signs or dispatches.
  'src/devnet-demo/never-signed-line.mjs': { effect: {}, pure: ['checkChainRoute', 'closedCommitmentProof', 'createNeverSignedProof'] },
  // Filing delivered orders saves two lists of row digests in the transport journal; it signs, sends and deletes nothing.
  'src/devnet-demo/journal-filing.mjs': { effect: {}, pure: ['commitMembership', 'completedGroups', 'deliveredOrder', 'fileDeliveredOrders', 'fullWindowEnd', 'historyFor', 'unpaidOrder'] },
  'src/devnet-demo/signed-judge.mjs': { effect: {}, pure: ['isWalletMessage', 'judgeSigned', 'odd', 'signedContent', 'signedHistoryReader'] },
  // Closing an expired commitment reads the chain and the journals and saves the decision; it signs and sends nothing.
  // Only the sweep started by the guarded host supplies the checkpoint that saves the checked block in the journal.
  'src/devnet-demo/commitment-blocks.mjs': { effect: { checkCommitmentBlocks: ['startSellerHost'] }, pure: ['longWindow'] },
  'src/devnet-demo/commitment-close.mjs': { effect: {}, pure: ['expiredAgreement', 'markClosedCommitment', 'sweepCommitments', 'trackCommitments'] },
  'src/devnet-demo/commitment-sweep.mjs': { effect: {}, pure: ['commitmentSweep'] },
  'src/devnet-demo/commitment-window.mjs': { effect: {}, pure: ['bindCommitmentWindow', 'commitmentKey', 'commitmentWindow', 'guardCommitmentPasses'] },
  'src/devnet-demo/unpaid-commitment.mjs': { effect: {}, pure: ['completeUnpaidProof', 'paymentAssignments', 'watchUnpaidCommitments'] },
  // A window claim only compares and replaces its own local journal row; it releases, signs and sends nothing.
  'src/devnet-demo/locked-window.mjs': { effect: {}, pure: ['takeWindow'] },
  // Filing a verified outcome only reads and replaces local journal rows.
  'src/devnet-demo/unpaid-dispatch.mjs': { effect: {}, pure: ['compactUnpaidDispatch', 'unpaidDispatchObserved'] },
  'src/devnet-demo/unpaid-dispatch-store.mjs': { effect: {}, pure: ['isFiledRow', 'saveObservedHistory'] },
  'src/devnet-demo/unpaid-history.mjs': { effect: {}, pure: ['checkUnpaidHistory', 'mayPayOrder'] },
  'src/devnet-demo/node-chain-readers.mjs': { effect: {}, pure: ['createNodeChainReaders', 'createReadOnlyDemosSr2Journal', 'revocationProofAnswers'] },
  'src/devnet-demo/durable-file.mjs': { effect: {  }, pure: ['publishFileExclusive', 'readFileUpTo', 'replaceFile', 'syncDirectory', 'syncFile'] },
  'src/devnet-demo/late-write-watch.mjs': { effect: {  }, pure: ['lateWriteWatchOpen', 'watchLateWrite'] },
  'src/devnet-demo/listing.mjs': { effect: { createDevnetDemoListingPublisher: ['createDevnetDemoListingPublisher'],
    resumeDevnetDemoListingPublication: ['resumeDevnetDemoListingPublication', 'resumeRetained'] }, pure: ['authenticatedListingReadback', 'authenticatedListingReceipt', 'signedListingValid'] },
  'src/devnet-demo/native-delivery.mjs': { effect: { createDevnetDemoDeliveryCapability: ['createDevnetDemoDeliveryCapability', 'createDevnetDemoDeliveryCapability.submit'] }, pure: ['hasDevnetDeliveryEvidenceReader', 'hasDevnetPurchasedReportReader', 'readDevnetDeliveryEvidence', 'readDevnetPurchasedReport'] },
  'src/devnet-demo/approval-history.mjs': { effect: {}, pure: ['addressHistory'] },
  'src/devnet-demo/operator-approval.mjs': { effect: {  }, pure: ['composeSellerApproval', 'confirmedWriteOs', 'createExactOperatorApproval', 'createSellerContextAdmission', 'cutTornContextLine', 'decidedFromJournals', 'heldPolicyBudget', 'hourlyShare', 'operatorClosingError', 'parsePolicyLedger', 'policyRefusal', 'releaseSellerContextHolds', 'sellerApprovalSettings', 'sellerIssuanceJournalIds', 'sellerPurchaseSource', 'sellerStartsPerHour', 'serializedPolicy', 'signedContentDebitOs', 'stillAuthorizedToSign', 'stillOpenBeforePayment', 'withContextHolds'] },
  'src/devnet-demo/party-vet-store.mjs': { effect: {  }, pure: ['createInMemoryPartyVetStore', 'openPartyVetStore'] },
  // The passive Listing reader only reads a node and authenticates what it reads; it signs, sends and recovers nothing.
  'src/devnet-demo/passive-listing-reader.mjs': { effect: {  }, pure: ['createPassiveListingReader'] },
  'src/devnet-demo/seller-node-wallet.mjs': { effect: { createSellerNodeWallet: ['createSellerNodeWallet'] }, pure: [] },
  'src/devnet-demo/seller-enrollment-reader.mjs': { effect: {  }, pure: ['openVerifiedEnrollmentReader'] },
  'src/devnet-demo/seller-purchase-source.mjs': { effect: {  }, pure: ['isPaymentTxRef', 'sellerHeldEvidenceJobs', 'sellerHoldNotice', 'sellerRecordsPurchaseResolver'] },
  // The operator's approval settings are only checked and counted.
  'src/devnet-demo/approval-settings.mjs': { effect: {}, pure: ['beforePaymentLimits', 'hourlyShare', 'sellerApprovalSettings', 'sellerPurchaseSource', 'sellerStartsPerHour'] },
  'src/devnet-demo/seller-state-lock.mjs': { effect: {  }, pure: ['acquireSellerBackupLock', 'acquireSellerStateLock', 'isSellerLockText', 'sellerLockProof', 'sellerStateHolderState'] },
  'src/devnet-demo/seller-wallet-session.mjs': { effect: { createSellerWalletSession: ['createSellerWalletSession', 'sellerWalletSession.finalize', 'publish'] },
    pure: ['createNodeAuthorityReader', 'createReadOnlyEvidenceFetch', 'isSellerWalletSession', 'sellerRecordProof', 'sellerWithheldReopen'] },
  // The cleanup's reader reads two Vet addresses back; it signs, sends and resends nothing.
  'src/devnet-demo/unsigned-vet.mjs': { effect: {}, pure: ['endedVetWrite', 'onlyVetIntent', 'vetDecisionHistory'] },
  'src/devnet-demo/vet-cleanup-read.mjs': { effect: {}, pure: ['keepVetCleanupReads', 'keptVetCleanupReads', 'vetCleanupReader'] },
  'src/devnet-demo/stop-request.mjs': { effect: {  }, pure: ['requestStop', 'stopRequested'] },
  // The wallet's asks link a request to its sign line and have the ledger save that the key was asked; they sign and send nothing.
  'src/devnet-demo/wallet-asks.mjs': { effect: {}, pure: ['announceWalletAsk', 'announcedOperation', 'linkSignLine', 'recordWalletAsk', 'signLineOfThisProcess'] },
  // The wallet journals' room reads stored rows and free disk space and answers or refuses. Its report can file delivered orders; it signs and sends nothing.
  'src/devnet-demo/wallet-journal-room.mjs': { effect: {  }, pure: ['createWalletJournalRoom', 'freeDiskBytes', 'journalRowFacts', 'walletJournalReport'] },
  // The terminal prompt only shows an ask and reads its answer; the approver that asked records it, and signs nothing.
  'src/devnet-demo/terminal-approval-prompt.mjs': { effect: {  }, pure: ['askTerminalApproval', 'terminalApprovalAvailable'] },
  // The testnet Listing admission reads the node and appends to its own log; it signs and sends nothing, and its answer is no
  // authority until the policy that asked appends its own sign line.
  'src/devnet-demo/testnet-listing-admission.mjs': { effect: {  }, pure: ['createTestnetListingAdmission', 'createTestnetListingAdmissionLog', 'readTestnetListingAdmission'] },
  'src/devnet-demo/storage-write-recovery.mjs': { effect: { storageWriteRpcSigner: ['storageWriteRpcSigner'] }, pure: ['classifyStorageWriteSubmission', 'rpcEnvelope', 'storageWriteAbsent', 'storageWriteAccountNonce', 'storageWriteConfirmationMatches', 'storageWriteIdentityMatches'] },
  'src/devnet-demo/wallet-signature-pass.mjs': { effect: { signInPass: ['effectBoundary'], signRetainedInPass: ['effectBoundary'] }, pure: [] },
  'src/devnet-demo/write-exclusion.mjs': { effect: {  }, pure: ['createWriteExclusionRule', 'executionWindow'] },
  // Discovery signs only through the read-only role, which enforces the guard for a ready document itself.
  'src/discovery-document.mjs': { effect: {}, pure: ['createDiscoveryPublisher'] },
  'src/host-connections.mjs': { effect: {}, pure: ['trackConnections'] },
  // The gate only refuses; the owned work and the phases track, wait and abort, and sign or send nothing.
  'src/host-effect-gate.mjs': { effect: {}, pure: ['createHostEffectGate', 'isHostClosed'] },
  'src/host-listen.mjs': { effect: {}, pure: ['listenOrRefuse'] },
  'src/host-owned-work.mjs': { effect: {}, pure: ['createOwnedWork', 'isDeadlineMs', 'startDeadline', 'withinDeadline'] },
  'src/host-phases.mjs': { effect: {}, pure: ['createHostPhases'] },
  'src/host-startup-abort.mjs': { effect: {}, pure: ['watchStartupAbort'] },
  // The bounded view of the operator's anchor adds a deadline to its reads and hands every other call to that anchor, which has its own guard.
  'src/bounded-artifact-reads.mjs': { effect: {}, pure: ['boundedArtifactReads'] },
  'src/host.mjs': { effect: { startSellerHost: ['startSellerHost'] }, pure: [] },
  'src/journal-directory-state.mjs': { effect: {}, pure: ['wireJournalState'] },
  'src/kill-switch.mjs': { effect: {}, pure: ['createStopCheck', 'killState', 'readStopPredicate'] },
  'src/kit-operation-guard.mjs': { effect: {}, pure: ['KitOperationGuardError', 'assertKitOperationAdmitted', 'kitOperationAdmitted'] },
  'src/mcp/seller-content.mjs': { effect: {  }, pure: ['escapeJson', 'sellerData'] },
  'src/operations.mjs': { effect: {  }, pure: ['OperationError'] },
  'src/private-directory.mjs': { effect: {  }, pure: ['createPrivateDirectory', 'isPrivateDirectory'] },
  'src/public-routes.mjs': { effect: {}, pure: ['createPublicRoutes'] },
  'src/readiness.mjs': { effect: {}, pure: ['createHostReadiness'] },
  'src/seller-diagnostics.mjs': { effect: {  }, pure: ['createRefusalDiagnostics', 'refusalIdentity', 'sellerDiagnostic', 'writeDiagnosticLine'] },
  'src/seller-key.mjs': { effect: { openSellerKey: ['sellerKey.sign', 'sellerKey.readOnlyAnswerSigner'] }, pure: ['SellerKeyError', 'loadKeyFile', 'parseSellerKeyRecord', 'runtimeSupported'] },
  'src/seller-runtime.mjs': { effect: {}, pure: ['runtimeSupported'] },
  'src/util/bounded-resolution.mjs': { effect: {  }, pure: ['boundedResolutionValue', 'isResolverDeadline', 'resolveWithDeadline'] },
  'src/util/combining.mjs': { effect: {  }, pure: ['assertCombiningMarkLimit', 'assertNewText'] },
  'src/util/deferred-store.mjs': { effect: {  }, pure: ['deferredStore'] },
  'src/util/http.mjs': { effect: {  }, pure: ['OutboundError', 'fetchBoundedJson'] },
  'src/util/immutable-readbacks.mjs': { effect: {  }, pure: ['createImmutableReadbacks'] },
  'src/util/plain-values.mjs': { effect: {  }, pure: ['deepFreeze', 'isRecord'] },
  'src/util/printable.mjs': { effect: {  }, pure: ['printable'] },
  'src/util/saved-text.mjs': { effect: {  }, pure: ['assertUnsavedText', 'isSavedText', 'savedAgreementOf'] },
  'src/util/text.mjs': { effect: {  }, pure: ['cutText'] },
});

// Classification of every function member a constructor's capability hands out, keyed '<file>#<constructor>' (built in
// helpers/kit-returned-capabilities.mjs). A member's class is what that member can reach, never the class of the export that
// returned it: an effect member names the guard entries it reaches at each call (each listed in kit-operation-guard.test.mjs), a
// role member is one of the seller key's closed non-effect roles, and a pure member signs, sends and rebroadcasts nothing itself.
// For payment CREATEs, effects also name the enclosing journal guard for local writes and the call-time guard for deferred work.
// `()` is a capability that is itself a function; `a.b` is a function member of a plain object member. `as` names, for a plain
// object member that is itself another row's capability, the row it is enumerated against. A row that equals another row (an
// accessor that hands back a capability another constructor built) is that row.
const PROVIDER_CALLS = ['agreementContextProvider.resolveBuyer', 'agreementContextProvider.recoverBuyer'];
// Guards other than an assertKitOperationAdmitted entry, each with the source text that makes the check, which the test reads:
// the client package's purchase hold, which its effect boundary, wallet factory and transport facade check at every pass, request
// and active transport call, and the artifact anchor's resend, which a read makes only while the kit guard admits.
export const OTHER_GUARDS = Object.freeze({
  sellerTalk: [['src/dacs/negotiation.mjs', "if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');"]],
  talkDecision: [['src/dacs/negotiation/decisions.mjs', "if (!kitOperationAdmitted()) return { ok: false, code: 'kit_operation_guard_off' };"]],
  talkRecovery: [['src/dacs/negotiation/recovery.mjs', "if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');"]],
  talkLoop: [['src/dacs/negotiation/loop.mjs', "if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');"]],
  talkScheduler: [['src/dacs/negotiation/scheduler.mjs', "if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');"]],
  talkWorker: [['src/dacs/negotiation/worker.mjs', "if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');"]],
  talkConnection: [['src/dacs/negotiation/connection.mjs', 'const connected = () => kitOperationAdmitted() &&'],
    ['src/dacs/negotiation/connection.mjs', 'const opened = kitOperationAdmitted() &&']],
  talkPurchase: [['src/dacs/negotiation/purchase.mjs', "if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');"]],
  talkCommitment: [['src/dacs/negotiation/commitment.mjs', "if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');"]],
  clientPurchaseHold: [['../dacs-client/src/wallet/effect-boundary.mjs', 'assertPurchaseActionsAdmitted();'],
    ['../dacs-client/src/wallet/node-wallet-session.mjs', 'assertAdmitted: assertPurchaseActionsAdmitted']],
  'artifactAnchor.resend': [['src/devnet-demo/retained-create-recovery.mjs', 'if (!kitOperationAdmitted()) {']],
  // The journal checks the network before entering the SQLite writer. Its private helpers run inside that transaction.
  // Operator clearance uses the same writer after reading the held CREATE's fate.
  'signedCreate.locked': [
    ['src/dacs/payment-evidence-wallet-journal.mjs', 'if (error instanceof ConfirmationHeld) await locked(() => {\n        network.assertWrite();\n        replacementStatus(error.hash);'],
    ['src/dacs/payment-evidence-wallet-journal.mjs', 'const { due, conflict } = replacementStatus(txHash);\n        if (!due) throw new ConfirmationHeld(txHash, conflict);'],
    ['src/dacs/payment-evidence-wallet-journal.mjs', 'network.assertWrite();\n    if (immediate && queue) throw journalBusy();'],
    ['src/dacs/payment-evidence-wallet-journal.mjs', 'return await locked(() => change({ signatureDomain, observedFate, progress, preliminary: !signs }), undefined, progress);'],
    ['src/dacs/payment-evidence-wallet-journal.mjs', 'await replacements.landedAfterAll(input.logicalAddress, live, checked,'],
    ['src/dacs/payment-evidence-wallet-journal.mjs', 'replacements.supersede(input.logicalAddress, live.txHash,'],
    ['src/dacs/payment-evidence-wallet-journal.mjs', 'return locked(() => {\n      const { outcome: recorded } = heldRowToClear(request);'],
    ['src/dacs/payment-evidence-wallet-journal.mjs', "if (outcome === 'superseded') replacements.supersede(logicalAddress, txHash, checked);"],
  ],
  // markedSend returns the sender. It checks the network and permit again at dispatch.
  'paymentCreate.markedSend': [
    ['src/dacs/payment-evidence-wallet-journal.mjs', 'withDeadline: (call, timeout) => confirmation.run(() => withDeadline(call, timeout), Boolean(beforeSend), () => invoked)'],
    ['src/dacs/payment-create-markers.mjs', 'const check = () => {\n            network.assertWrite();\n            permit();'],
    ['src/dacs/payment-create-markers.mjs', "await locked(() => { check(); moveMarker(input.logicalAddress, marker, 'sending'); }"],
    ['src/dacs/payment-create-markers.mjs', 'try { check(); } catch (error) {\n            if (sending) await recordStop('],
    ['src/dacs/payment-create-markers.mjs', 'return broadcast(retained, { signal, ...extra });'],
  ],
  // Supersession and the ended-row loop save under the writer lock. The
  // progress loop runs after rollback. Each closure checks at the INSERT.
  'replacements.prepareSave': [
    ['src/dacs/payment-evidence-wallet-journal.mjs', 'createReplacements({ db, table, now, network, readTimeoutMs,'],
    ['src/dacs/payment-evidence-wallet-journal.mjs', 'state.value.saveProof = replacements.prepareSave(signed, state.value);'],
    // A projected proof hands the same guarded save back to the writer.
    ['src/dacs/payment-evidence-replacements.mjs', 'if (proof) return { proof, saveProof: pending.saveProof };'],
    ['src/dacs/payment-evidence-wallet-journal.mjs', 'const projected = live ? replacements.takeProjected(live) : undefined;'],
    ['src/dacs/payment-evidence-wallet-journal.mjs', 'state.value.saveProof = projected.saveProof;'],
    ['src/dacs/payment-evidence-replacements.mjs', 'return () => {\n      network.assertWrite();\n      const saved = db.prepare(`INSERT OR REPLACE INTO journal_meta'],
    ['src/dacs/payment-evidence-replacements.mjs', 'saveProof?.();'],
    ['src/dacs/payment-evidence-replacements.mjs', 'for (const save of saves) save();'],
    ['src/dacs/payment-evidence-wallet-journal.mjs', 'for (const save of progress) save();'],
  ],
});
const CLIENT_HOLD = ['clientPurchaseHold'];
// The client-only signed relay exposes an Agreement transport. Seller sessions use the demo
// transport instead, so their exact member lists must not include giveBackLease.
export const SIGNED_RELAY_CLASSIFICATION = Object.freeze({
  role: [], effect: { walletBinding: CLIENT_HOLD, giveBackLease: CLIENT_HOLD, rpc: CLIENT_HOLD },
  pure: ['binding', 'close'], // binding on this relay accepts only readback.
});
const prefixed = (prefix, names) => names.map((name) => `${prefix}.${name}`);
// The client transport facade: its active members run the purchase hold, its passive members only read or observe.
const TRANSPORT_ACTIVE = ['rpc', 'walletBinding', 'recoverStorageWrite', 'cancelNativeTransfer', 'withWalletNonceLock', 'binding'];
// checkRoute reads local context or checks the node build with the owner. It never uses the key or submits a transaction.
const TRANSPORT_PASSIVE = ['readRpc', 'observeBinding', 'checkRoute', 'chainReader', 'nativeTransferClaimed', 'nativeTransferCancelled', 'nativeTransferRefused', 'nativeNonceConsumer',
  'isWalletIdle', 'profile', 'onPurchaseStep', 'onStorageWriteResend', 'reserveRpcAuth', 'close'];
const LOCAL_JOURNAL = ['appendUnderLock', 'close', 'compareAndPut', 'entries', 'entriesSync', 'get', 'inspectLocks', 'put', 'putPaymentPair', 'releaseAbandonedLock', 'usage', 'withOwnedOrAcquiredLane', 'withWalletLock'];
const JOURNAL_ROOM = ['bindFiling', 'bindOpenOrders', 'checkPublication', 'fitsNewOrder', 'report', 'takePass'];
const EVIDENCE_JOURNAL_KEY = 'src/dacs/payment-evidence-wallet-journal.mjs#createPaymentEvidenceWalletJournal';
const EVIDENCE_CONSUMER_KEY = 'src/dacs/native-payment-evidence-consumer.mjs#createNativePaymentEvidenceConsumer';
const EVIDENCE_PASS_KEY = 'src/dacs/payment-evidence-pass.mjs#createPaymentEvidencePass';
const EVIDENCE_EFFECTS = ['approveAhead', 'signCreate', 'approveSendAhead', 'broadcast'];
const EVIDENCE_READS = ['readAccountNonce', 'readTransactionState'];
// The four effect members of a payment-evidence adapter or pass, named `<member>` after `memberPrefix`, each guarded at its call
// as `<guardPrefix>.<member>`.
const evidenceEffects = (guardPrefix, memberPrefix = '') => Object.fromEntries(EVIDENCE_EFFECTS.map((member) => [`${memberPrefix}${member}`, [`${guardPrefix}.${member}`]]));
// The seller's Node wallet composition, as createSellerNodeWallet returns it and the port's finalize hands it on; `transport` is the
// facade's member name (`sourceCapability` on the wallet). Its wallet factory and passes sign only through the client's effect gate.
const nodeWalletRow = (transport, extraPure = []) => ({ role: [],
  effect: Object.fromEntries([['walletFactory', CLIENT_HOLD], ['effectPass', CLIENT_HOLD], ['runInEffectPass', CLIENT_HOLD], ...prefixed(transport, TRANSPORT_ACTIVE).map((name) => [name, CLIENT_HOLD])]),
  pure: ['close', 'readBalance', ...extraPure, ...prefixed('artifactJournal', LOCAL_JOURNAL), ...prefixed('journalRoom', JOURNAL_ROOM), ...prefixed('observer', ['observe', 'provenance', 'readNodeInfo']), ...prefixed(transport, TRANSPORT_PASSIVE)] });
// The wallet hands out the client's payment-evidence adapter, guarded at each effect call; the finalized session hands out instead
// its own journal over the session's passes, the consumer anchoring through it, and endApprovalWaits, which only aborts a signal.
// The wallet's qualify is the node qualification read the effect gate and the anchor's preflights run. Its withheldReopen, for the
// anchor and the Listing command's retained send, guards register, registerListingSignedHeld and reopen at each call; its eligibility
// is a read.
const walletRow = () => {
  const row = nodeWalletRow('sourceCapability', ['qualify', 'withheldReopen.eligibility']);
  return { ...row, effect: { ...row.effect, ...evidenceEffects('paymentEvidenceAdapter', 'paymentEvidenceAdapter.'),
    'withheldReopen.register': ['withheldReopen.register'], 'withheldReopen.registerListingSignedHeld': ['withheldReopen.registerListingSignedHeld'],
    'withheldReopen.reopen': ['withheldReopen.reopen'] }, pure: [...row.pure, ...prefixed('paymentEvidenceAdapter', EVIDENCE_READS)] };
};
const sessionRow = () => ({ ...nodeWalletRow('transport', ['acquireConnectionFence', 'endApprovalWaits']), as: { paymentEvidence: EVIDENCE_JOURNAL_KEY, nativePaymentEvidence: EVIDENCE_CONSUMER_KEY } });
const JOURNAL_WRITE = ['signedCreate.locked'];
const EVIDENCE_JOURNAL = { role: [], effect: { clearHeldWrite: JOURNAL_WRITE, anchorEvidence: ['anchorEvidence'], ensureEvidence: ['ensureEvidence'], reconcilePaymentEvidence: ['reconcilePaymentEvidence'] },
  pure: ['close', 'readSignedProjection'] };
const DELIVERABLE_JOURNAL = { role: [], effect: { clearHeldWrite: JOURNAL_WRITE, submitAuthorized: ['guardedCreate'], resume: ['guardedCreate'] },
  pure: ['close', 'readSignedProjection', 'readWithheldCreateScope', 'requireWithheldCreateScope', 'withheldMarkerOf'] };
const LEDGER_LOCAL = ['accept', 'acceptedForEntry', 'acceptWithin', 'attempt', 'closeLostValidations', 'importAccepted', 'jobBinding', 'recordFailed', 'recordFailedWithin', 'retained', 'retainedForSession'];
const AGENT_EFFECTS = ['agreementState', 'bundleRequest', 'commit', 'commitOnSignature', 'countersign', 'receiveProposal', 'reconcileTransport', 'resume', 'submitDelegatedPayment', 'submitLatePayment', 'submitPayment'];
const EFFECT_ROUTE_PATHS = ['/dacs/v1/agreements/proposals', '/dacs/v1/bundles/countersignature', '/dacs/v1/bundles/request', '/dacs/v1/commitments', '/dacs/v1/commitments/signature', '/dacs/v1/payments'];
const PARTY_VET_STORE = { role: [], effect: {}, pure: ['close', 'entries', 'read', 'update', 'usage'] };
// The read-only connection pair: the client's authority capability (no sign or send) and its connection reader.
const CONNECTION_PAIR = { role: [], effect: {}, pure: ['connectionAuthority', 'authority.authorityRpc', 'authority.claim', 'authority.context', 'authority.connectionGeneration'] };
// The chain readers only read the finalized session: nothing they call signs or sends.
const CHAIN_READER_MEMBERS = ['observePayment', 'readCommitmentReceipt', 'sessionAdmission.admit', 'sessionAdmission.resolveVetRecord', 'sessionAdmission.readVetAnchorReceipt',
  'sessionAdmission.verifyVetAnchorReceipt', 'sessionAdmission.readRevocationSurfaces', 'sessionAdmission.readRevocationMarker'];
export const RETURNED_CLASSIFICATION = Object.freeze({
  'src/dacs/negotiation/host.mjs#openSellerNegotiation': { role: [],
    effect: { 'runtime.entry': ['sellerTalk'], 'runtime.act': ['sellerTalk'], 'runtime.resume': ['sellerTalk'], 'runtime.start': ['sellerTalk'],
      'runtime.wake': ['talkLoop'], 'runtime.push': ['talkLoop'], commitTalk: ['talkCommitment'], commitDeal: ['talkCommitment'], firstRequest: ['talkPurchase'] },
    pure: ['runtime.status', 'runtime.running', 'runtime.stop', 'runtime.socketState', 'places.reserve', 'places.reserveTalk',
      'places.sweep', 'places.sessionState', 'jobs', 'admit', 'talkAllowed', 'payment.liveBinding', 'payment.readKill', 'payment.readTalk'] },
  // Only reads and compares. The agent signs and sends behind it.
  'src/dacs/negotiation/range-payment.mjs#createRangePaymentCheck': { role: [], effect: {}, pure: ['current', 'verified'] },
  'src/dacs/negotiation/first-request.mjs#createFirstRequest': { role: [], effect: { firstRequest: ['talkPurchase'] }, pure: [] },
  'src/dacs/negotiation/answering.mjs#createTalkAnswers': { role: [], effect: { connectSocket: ['talkConnection'], processJob: ['talkWorker', 'talkConnection', 'talkPurchase', 'effectBoundary'], act: ['talkDecision'], resume: ['talkLoop'] },
      pure: ['resolveAgreement', 'authorize', 'current', 'now', 'owes', 'read'] },
  'src/dacs/negotiation/connection.mjs#createTalkConnection': { role: [], effect: { connectSocket: ['talkConnection'], scan: ['talkConnection'], join: ['effectBoundary'], reply: ['talkConnection'], send: ['talkConnection'], sendBox: ['talkConnection'] },
      pure: ['leave', 'ready', 'rescan', 'sealBox', 'socketOf', 'takeInputs'] },
  'src/dacs/negotiation/closed-deal.mjs#createClosedDeal': { role: [], effect: { run: ['talkPurchase', 'talkConnection'] }, pure: ['resolve'] },
  'src/dacs/seller-range-record.mjs#createRangeRecord': { role: [], effect: {}, pure: ['boundAgreementHashOf', 'readAdoptedSession', 'retainTalkAgreement', 'saveAdoptedSession', 'saveFinalizedSession', 'saveTalkBinding'] },
  'src/dacs/negotiation/authority.mjs#createSellerAuthority': { role: [], effect: { maySellerSign: ['effectBoundary'] }, pure: ['admit', 'reserveAgreement', 'talkAllowed', 'terminalAllowed'] },
  'src/dacs/negotiation/agreement-step.mjs#createAgreementReader': { role: [], effect: {}, pure: ['decide', 'proposalBytes', 'receive', 'waiting'] },
  // Readers of saved records and proved checks.
  'src/dacs/negotiation/place-ports.mjs#createTalkPlacePorts': { role: [], effect: {}, pure: ['inspect', 'readBinding'] },
  'src/dacs/negotiation/check-ports.mjs#createTalkCheckPorts': { role: [], effect: {},
    pure: ['current', 'ownList.read', 'readEnds', 'readPayment', 'readSavedRequest', 'refresh', 'renew'] },
  'src/dacs/negotiation/reservations.mjs#createTalkReservations': { role: [], effect: {}, pure: ['reserve', 'reserveTalk', 'sessionState', 'sweep'] },
  'src/dacs/negotiation/store.mjs#createTalkStore': { role: [], effect: {}, pure: [
    'lifecycle.load', 'lifecycle.create', 'lifecycle.compareAndSwap', 'talk.load', 'talk.create', 'talk.compareAndSwap',
    'talk.withCapacity', 'talk.withJob', 'talk.inventory', 'talk.directoryOf', 'talk.reportPlace',
  ] },
  'src/dacs/negotiation/scheduler.mjs#createTalkScheduler': { role: [], effect: { check: ['talkScheduler'], retry: ['talkScheduler'] }, pure: ['cancel'] },
  'src/dacs/negotiation/worker.mjs#createTalkWorker': { role: [], effect: { open: ['talkWorker'], ingest: ['talkWorker'], markClosed: ['talkWorker'], retryRound: ['talkWorker'] }, pure: ['hooks'] },
  'src/dacs/negotiation/loop.mjs#runTalks': { role: [], effect: { wake: ['talkLoop'], push: ['talkLoop'] }, pure: ['stop', 'done', 'socketState', 'queueSize'] },
  'src/dacs/negotiation/worker.mjs#runTalks': { role: [], effect: { wake: ['talkLoop'], push: ['talkLoop'] }, pure: ['stop', 'done', 'socketState', 'queueSize'] },
  'src/dacs/negotiation.mjs#createSellerTalk': { role: [], effect: { entry: ['sellerTalk'], act: ['sellerTalk'], resume: ['sellerTalk'], start: ['sellerTalk'], wake: ['talkLoop'], push: ['talkLoop'] }, pure: ['status', 'running', 'stop', 'socketState'] },
  'src/dacs/negotiation/order.mjs#buildFourHooks': { role: [], effect: {}, pure: ['numberFloor', 'mayConfirmReply', 'firstArrival', 'firstSubmitted'] },
  'src/dacs/negotiation/purchase.mjs#createTalkPurchase': { role: [], effect: { publishComplete: ['talkPurchase'], handleRepeatProposal: ['talkPurchase'], adoptOnCommitmentRequest: ['talkPurchase'], closeExpired: ['talkPurchase'] }, pure: [] },
  'src/dacs/negotiation/commitment.mjs#createTalkCommitment': { role: [], effect: { commitTalk: ['talkCommitment'] }, pure: [] },
  'src/dacs/negotiation/commitment-ports.mjs#openTalkCommitment': { role: [], effect: { commitTalk: ['talkCommitment'] }, pure: [] },
  // Job-local bookkeeping and passive receipt reads. The journal cannot sign or send.
  'src/dacs/negotiation/private-delivery.mjs#createPrivateDeal': { role: [], effect: {}, pure: ['boundAgreementHashOf', 'resolve'] },
  'src/devnet-demo/seller-wallet-session.mjs#createSellerWalletSession.finalize()': sessionRow(),
  'src/devnet-demo/seller-node-wallet.mjs#createSellerNodeWallet': walletRow(),
  [EVIDENCE_PASS_KEY]: { role: [], effect: evidenceEffects('paymentEvidence'), pure: EVIDENCE_READS },
  'src/dacs/host-stages.mjs#openSellerStages': { role: [], effect: { finalize: ['sellerWalletSession.finalize', 'effectBoundary'] }, pure: ['bootstrap.current', 'bootstrap.enter', 'close', 'local'] },
  'src/seller-key.mjs#loadKeyFile': { role: [], effect: {}, pure: ['bytes', 'destroy', 'redact', 'text', 'toJSON'] },
  'src/devnet-demo/create-pass.mjs#currentAuthorizationFor': { role: [], effect: {}, pure: ['()'] },
  // The channel publishes and waits but signs nothing: an answer it resolves still goes through the pass. `closed` is a promise.
  'src/cli/approval-channel.mjs#openApprovalChannel': { role: [], effect: {}, pure: ['authorize', 'close'] },
  // The operation view runs the caller's checks; endAsk only aborts its own signal, as endApprovalWaits does.
  'src/devnet-demo/create-operation.mjs#currentCreateOperation': { role: [], effect: {}, pure: ['askWindowMs', 'endAsk', 'isOpen'] },
  // The hold signs and sends nothing: revision() reads it, release() and finish() settle an approval the pass did not use.
  'src/devnet-demo/approval-hold.mjs#createApprovalHold': { role: [], effect: {}, pure: ['finish', 'keyReached', 'release', 'revision'] },
  // The handler function also carries finishAccepted, which runs the same payment route and reaches the same guards: reserveCoordinated
  // before anything is stored, then effectBoundary. A function's own members are not listed here, so seller-open-payments.test.mjs
  // runs it while the guard refuses.
  'src/dacs/seller-http.mjs#createSellerHttpHandler': { role: [], effect: { '()': ['effectBoundary', 'issue', 'reserveCoordinated'] }, pure: [] },
  // It runs the handler's own payment route over a payment the seller accepted, so it reaches what that route reaches.
  'src/dacs/seller-open-payments.mjs#createOpenPaymentPass': { role: [], effect: { '()': ['effectBoundary', 'issue', 'reserveCoordinated'] }, pure: [] },
  // Its `anchor` is a view of the operator's own anchor, not a plain object; that anchor's guards are its own row's.
  'src/bounded-artifact-reads.mjs#boundedArtifactReads': { role: [], effect: {}, pure: ['drain'] },
  // The kept payment commands are only read.
  'src/dacs/seller-delegated-command.mjs#keptPaymentCommands': { role: [], effect: {}, pure: ['jobs', 'ofJob', 'sessionEnded'] },
  // It runs the handler's own payment route and answer writer, so it reaches what the handler reaches.
  'src/dacs/seller-payment-dispatch.mjs#createPaymentDispatch': { role: [], effect: { '()': ['effectBoundary', 'issue', 'reserveCoordinated'] }, pure: [] },
  'src/dacs/seller-http.mjs#createCompletedOutcomeReader': { role: [], effect: {}, pure: ['completedOutcomeWithoutReservation'] },
  'src/dacs/seller-http.mjs#createOrdinaryCompletionPort': { role: [], effect: {}, pure: ['capture'] },
  'src/dacs/seller-wire-requests.mjs#createWireContext': { role: ['readSigner', 'signer.readOnlyAnswerSigner'],
    effect: { 'answers.signAnswer': ['effectBoundary'], 'reservations.reserveCoordinated': ['reserveCoordinated'], 'signer.sign': ['sellerKey.sign'], plannedAgreementOf: ['agreementContextProvider.recoverBuyer'] },
    pure: ['admitPresentation', 'bindPlannedAgreementReader', 'continuationFor', 'local', 'now', 'readCommitmentReceipt', 'ready', 'reservations.addPreAccountingGate', 'retainedFor', 'stopped',
      'tuple', ...prefixed('store', ['bind', 'close', 'contextHoldState', 'jobSlotReleased', 'purchaseProfile', 'readSavedRequest', 'sessionTerminal'])] },
  'src/dacs/seller-context-route.mjs#createSellerContextRoute': { role: [], effect: { challengeOnWire: ['issue'] }, pure: [] },
  'src/dacs/seller-context-route.mjs#createSellerContextRecords': { role: [], effect: {}, pure: ['completedScope', 'exactRequest', 'retainedBody'] },
  'src/seller-diagnostics.mjs#createRefusalDiagnostics': { role: [], effect: {}, pure: ['()'] },
  'src/kill-switch.mjs#createStopCheck': { role: [], effect: {}, pure: ['()'] },
  'src/readiness.mjs#createHostReadiness': { role: [], effect: {}, pure: ['current'] },
  'src/host-effect-gate.mjs#createHostEffectGate': { role: [], effect: {}, pure: ['assertLocalEffectAdmission', 'close', 'stopCheck'] },
  'src/host-owned-work.mjs#createOwnedWork': { role: [], effect: {}, pure: ['failures', 'pending', 'settled', 'track'] },
  'src/host-phases.mjs#createHostPhases': { role: [], effect: {}, pure: ['abortForStartup', 'finish', 'markStartFailed', 'own', 'phase', 'serve'] },
  // `journal` is the journal's data handle; only `current` is a function.
  'src/journal-directory-state.mjs#wireJournalState': { role: [], effect: {}, pure: ['current'] },
  // A ready document is signed only through the read-only role; times() and close() sign nothing.
  'src/discovery-document.mjs#createDiscoveryPublisher': { role: ['serve'], effect: {}, pure: ['close', 'times'] },
  'src/public-routes.mjs#createPublicRoutes': { role: ['answer'], effect: {}, pure: ['serves'] },
  // The production readDeploymentEvidence verifies the packaged record; it reads and signs nothing else.
  'src/devnet-demo/deployment-qualification.mjs#createVerifiedDeploymentEvidenceReader': { role: [], effect: {}, pure: ['()'] },
  'src/dacs/seller-context-route.mjs#contextOperationView': { role: [], effect: {}, pure: ['()'] },
  'src/dacs/seller-context-route.mjs#savedEvaluationFor': { role: [], effect: {}, pure: ['()'] },
  'src/dacs/seller-context-route.mjs#completedContextOutcome': { role: [], effect: {}, pure: ['()'] },
  'src/dacs/seller-context-continuation.mjs#createContinuationCheck': { role: [], effect: {}, pure: ['()'] },
  'src/dacs/seller-context-continuation.mjs#createAcceptedContinuation': { role: [], effect: { '()': ['agreementContextProvider.recoverBuyer'] }, pure: [] },
  'src/dacs/seller-context-attempt.mjs#createContextAttempt': { role: [], effect: { writable: ['runningCheck'] }, pure: ['close', 'isClosed', 'run'] },
  'src/dacs/seller-planned-agreement.mjs#createPlannedAgreementReader': { role: [], effect: { '()': ['agreementContextProvider.recoverBuyer'] }, pure: [] },
  'src/dacs/seller-directed-vet.mjs#createSellerDirectedVet': { role: [], effect: { decide: ['sellerDirectedVet'], finish: ['sellerDirectedVet'] }, pure: ['saved', 'unsigned'] },
  'src/dacs/seller-admission-transaction.mjs#createContextAdmissionTransaction': { role: [],
    effect: { begin: ['begin'], compensate: ['compensate'], recheckBuyer: ['recheckBuyer'], reserveContext: ['reserveContext'], runningCheck: ['runningCheck'] },
    pure: ['addAcceptanceHook', 'admissionRecord', 'cleanupPending', 'credentialRead', 'fitsNewPurchase', 'jobEffectMutex', 'keepVetOperation', 'readinessCleanupPending', 'sweep', 'vetOperation'] },
  'src/dacs/seller-admission-transaction.mjs#admissionTransactionInternals': { role: [], effect: {}, pure: ['ownedIntent'] },
  'src/dacs/seller-admission-transaction.mjs#admissionRecordReader': { role: [], effect: {}, pure: ['()'] },
  'src/dacs/seller-admission-records.mjs#admissionRecordReader': { role: [], effect: {}, pure: ['()'] },
  'src/dacs/seller-transport-reads.mjs#createLedgerSources': { role: [], effect: {}, pure: ['activeHold', 'activeK1', 'ledgerSources', 'paymentTracked'] },
  'src/dacs/seller-transport-reads.mjs#createOrderReads': { role: [], effect: {}, pure: ['commitmentAnswered', 'deliveredOrUnpaid', 'neverCommitted', 'neverPaid', 'stepState'] },
  'src/dacs/seller-transport-reads.mjs#createReclaimPlans': { role: [], effect: {}, pure: ['countProfileHolds', 'emptyBinding', 'reclaimableContexts', 'reclaimableJobs', 'unretiredJobs'] },
  'src/dacs/operator-abort.mjs#createOperatorAbort': { role: [], effect: { '()': ['compensate'] }, pure: [] },
  'src/dacs/unpaid-reservation.mjs#createCheckEnd': { role: [], effect: { '()': ['compensate'] }, pure: [] },
  'src/dacs/unpaid-reservation.mjs#createSellerVetRowState': { role: [], effect: {}, pure: ['()'] },
  'src/dacs/unpaid-reservation.mjs#createUnpaidReservation': { role: [], effect: { end: ['compensate'] }, pure: ['facts'] },
  'src/dacs/unpaid-reservation.mjs#createVetAddressEvidence': { role: [], effect: {}, pure: ['()'] },
  'src/dacs/own-list-store.mjs#createOwnListStore': { role: [], effect: {}, pure: ['add', 'read', 'remove'] },
  'src/dacs/seller-reservation-accounting.mjs#createReservationCoordinator': { role: [], effect: { reserveCoordinated: ['reserveCoordinated'] }, pure: ['addPreAccountingGate'] },
  'src/dacs/seller-reservation-accounting.mjs#createReservationAccounting': { role: [], effect: { reserveAccounted: ['reserveAccounted'] }, pure: ['reservedRequest'] },
  'src/dacs/seller-reservation-accounting.mjs#createLiveAttemptGate': { role: [], effect: {}, pure: ['()'] },
  'src/dacs/seller-transport-auth.mjs#createSellerTransportStore': { role: [], effect: { 'challenges.issue': ['issue'], 'reservationAccounting.reserveAccounted': ['reserveAccounted'] },
    pure: ['bind', 'close', 'contextHoldState', 'jobSlotReleased', 'purchaseProfile', 'readSavedRequest', 'sessionTerminal', 'reservationAccounting.reservedRequest', 'challenges.purchaseProfile', ...prefixed('challenges', LEDGER_LOCAL)] },
  // countProfileHolds, readProfileFacts and readSavedRequest first save the session closures already observed, which returns those
  // orders' units, as flushTerminalObservations does; a closure is queued only while the kit operation is admitted. Their own reads
  // roll back. The other readers only answer from saved rows.
  'src/dacs/seller-transport-auth.mjs#sellerStoreInternals': { role: [], effect: { 'challenges.issue': ['issue'], terminalSession: ['terminalSession'] },
    pure: ['admissionCounts', 'bindTerminalCleanup', 'closeUnpaidOrder', 'countProfileHolds', 'finishedOrUnpaid', 'flushTerminalObservations', 'heldWithoutProfile', 'keepPurchaseProfileWithin', 'neverCommitted', 'neverPaid',
      'orderKind', 'paymentMayBeOpen', 'readProfileFacts', 'readSavedRequest', 'reserveAdmissionWithin', 'retainedReservationCount', 'retireSlots', 'retireSlotsWithin', 'sessionState', 'slotReleasedForReplay',
      'transaction', 'challenges.purchaseProfile', ...prefixed('challenges', LEDGER_LOCAL)] },
  'src/dacs/seller-purchase-capacity.mjs#createPurchaseCapacity': { role: [], effect: { terminalSession: ['terminalSession'] },
    pure: ['allocateWithin', 'allocationWithin', 'allotment', 'capacityReport', 'classify', 'fitsNewPurchase', 'flushTerminalObservations', 'recordExhaustion', 'releaseAllWithin',
      'releaseTerminalAllocations', 'retainedAllocated', 'returnRouteSlotWithin'] },
  'src/dacs/seller-start-share.mjs#createStartShare': { role: [], effect: {}, pure: ['nextFreeInMs', 'run'] },
  'src/devnet-demo/signed-judge.mjs#signedHistoryReader': { role: [], effect: {}, pure: ['()'] },
  'src/devnet-demo/wallet-journal-room.mjs#createWalletJournalRoom': { role: [], effect: {}, pure: JOURNAL_ROOM },
  'src/dacs/seller-completion-records.mjs#createCompletionRecords': { role: [], effect: {}, pure: ['complete', 'reservationRow'] },
  'src/dacs/accounting-reconciliation.mjs#createAccountingReconciler': { role: [], effect: {}, pure: ['reconcileStartup'] },
  'src/dacs/seller-challenge-ledger.mjs#createSellerChallengeLedger': { role: [], effect: { issue: ['issue'] }, pure: LEDGER_LOCAL },
  // `withRequestCheck` runs the signature it is given, with one more check before it; that signature is the guarded one.
  'src/dacs/seller-delegated-keys.mjs#openDelegatedCustody': { role: [], effect: { 'internals.signDelegatedRequest': ['sellerDelegatedKey.sign'], 'internals.withRequestCheck': ['sellerDelegatedKey.sign'] },
    pure: ['hostLease.assertCurrent', ...prefixed('internals', ['assertLease', 'now', 'open', 'readSession', 'registerSchema', 'reportRetirement', 'seal', 'transaction']),
      ...prefixed('sessions', ['begin', 'reports', 'state', 'sweep'])] },
  'src/dacs/seller-delegated-keys.mjs#sellerDelegatedKeyInternals': { role: [], effect: { signDelegatedRequest: ['sellerDelegatedKey.sign'], withRequestCheck: ['sellerDelegatedKey.sign'] },
    pure: ['assertLease', 'now', 'open', 'readSession', 'registerSchema', 'reportRetirement', 'seal', 'transaction'] },
  'src/dacs/seller-delegated-keys.mjs#copyDelegatedKey': { role: [], effect: {}, pure: ['zero'] },
  'src/dacs/seller-delegated-keys.mjs#sellerDelegatedKeyProbe': { role: [], effect: {}, pure: ['keyCopyZeroed'] },
  // The session store writes only its own rows; the challenge ledger's guarded issue runs its bootstrap callback.
  'src/dacs/seller-delegated-keys.mjs#sellerSessionStore': { role: [], effect: {}, pure: ['bootstrapAnswerOnIssue', 'completeAnswerRow', 'consumeChallengeUse', 'consumeUseOnAttempt',
    'delegatedDigest', 'delegationDigest', 'readAnswerRow', 'readFrozenBegin', 'reservePreCapability', 'stageBeginAnswer', 'stageRefusalAnswer'] },
  'src/dacs/seller-request-places.mjs#createJobLook': { role: [], effect: {}, pure: ['()'] },
  'src/dacs/seller-request-places.mjs#createRequestPlaces': { role: [], effect: {}, pure: ['read', 'take'] },
  // Each session route signs its staged answer only through the read-only role (completeSessionAnswer); bootstrap also signs its
  // internal challenge through the custody's guarded signer.
  'src/dacs/seller-delegated-sessions.mjs#createDelegatedSessionRoutes': { role: ['handlers./dacs/v1/sessions/begin', 'handlers./dacs/v1/sessions/bootstrap',
    'handlers./dacs/v1/sessions/identity', 'handlers./dacs/v1/sessions/replies'], effect: {}, pure: ['counterparty.evaluate', 'counterparty.issueChallenge', 'counterparty.readRecord', 'jobOf'] },
  'src/dacs/seller-replies.mjs#createSellerReplies': { role: ['handler'], effect: {}, pure: ['counterparty.evaluate', 'counterparty.issueChallenge', 'counterparty.readRecord'] },
  // The capability store writes only its own rows and the session generation; it signs nothing.
  'src/dacs/seller-delegated-capabilities.mjs#sellerCapabilityStore': { role: [], effect: {}, pure: ['bindDelegatedAgreement', 'mintCapability', 'readBootstrapDelegation', 'readCapabilityJob',
    'readIdentityPresentation', 'requireDelegatedCapability', 'requirePaymentReadback'] },
  // The command mount runs a dispatched command on the handler's own Base routes, which reach the same guarded entries as the handler.
  'src/dacs/seller-delegated-commands.mjs#createDelegatedCommands': { role: [], effect: { serve: ['effectBoundary', 'issue', 'reserveCoordinated'] }, pure: ['admitDelegatedBasePath'] },
  // `command` signs the internal request through the endpoint proof's guarded signer, then dispatches it to its Base route; each read
  // handler runs its Base route once through the mount's runner, which reaches the guarded entries a direct request reaches.
  'src/dacs/seller-delegated-command.mjs#createDelegatedCommand': { role: [],
    effect: { command: ['sellerDelegatedKey.sign', 'effectBoundary', 'reserveCoordinated'],
      'handlers./dacs/v1/agreements/state': ['effectBoundary', 'reserveCoordinated'], 'handlers./dacs/v1/bundles/buyer-copy': ['effectBoundary', 'reserveCoordinated'] },
    pure: [] },
  // `current` reads the host's discovery document, which the seller key's closed discovery role signs; `signEnvelope` signs through
  // the custody handle's guarded signer.
  'src/dacs/seller-endpoint-proof.mjs#createSellerEndpointProof': { role: ['current'], effect: { signEnvelope: ['sellerDelegatedKey.sign'] }, pure: [] },
  // Each context handler runs its Base context route once through the mount's runner, which reaches that route's guarded entries;
  // the other members read the stores and the agent, or bind the Agreement through the capability store, and sign nothing.
  'src/dacs/seller-delegated-context.mjs#createContextCommandRows': { role: [], effect: { 'contextChallenge.handler': ['issue'], 'context.handler': PROVIDER_CALLS },
    pure: ['commitment.precheck', 'commitmentSignature.precheck', 'context.rebuild', 'context.shape', 'contextChallenge.afterEffect', 'contextChallenge.rebuild', 'contextChallenge.shape',
      'payment.precheck', 'proposal.afterEffect', 'proposal.precheck'] },
  // Each effect handler runs its Base effect route once through the mount's runner, which reaches the guarded entries a direct
  // request of that route reaches; the rebuilds read the agent and the signed CREATE additions read the seller's own anchor.
  'src/dacs/seller-effect-rows.mjs#createEffectCommandRows': { role: [],
    effect: Object.fromEntries(['proposal', 'commitment', 'payment', 'bundleRequest', 'countersignature'].map((row) => [`${row}.handler`, ['effectBoundary', 'reserveCoordinated']])),
    pure: ['bundleRequest.rebuild', 'commitment.afterEffect', 'commitment.rebuild', 'countersignature.rebuild', 'payment.afterEffect', 'payment.rebuild', 'proposal.rebuild'] },
  'src/dacs/closed-bootstrap-gate.mjs#createClosedBootstrapGate': { role: [], effect: {}, pure: ['()'] },
  'src/dacs/bootstrap-scope.mjs#createBootstrapScopes': { role: [], effect: {}, pure: ['current', 'enter'] },
  'src/dacs/abandoned-purchase.mjs#createAbandonedPurchaseState': { role: [], effect: {}, pure: ['()'] },
  'src/dacs/abandoned-purchase.mjs#createOrderProof': { role: [], effect: {}, pure: ['()'] },
  'src/dacs/payment-ask-turns.mjs#createPaymentAskTurns': { role: [], effect: {}, pure: ['()'] },
  'src/dacs/context-work-registry.mjs#createContextWorkRegistry': { role: [], effect: {}, pure: ['drain', 'stop', 'track'] },
  'src/dacs/host-ownership.mjs#createHostOwnership': { role: [], effect: {}, pure: ['adopt', 'bindAdmissionBuyerLookup', 'bindSellerSessions', 'lease', 'release', 'settled', 'track', 'trackedCount'] },
  'src/dacs/compensation-proof.mjs#createContextEffectEvidence': { role: [], effect: {}, pure: ['()'] },
  'src/dacs/cosignature-answer.mjs#createCosignatureAnswer': { role: [], effect: { send: ['effectBoundary'] }, pure: [] },
  'src/dacs/agent-effect-signer.mjs#createAgentEffectSigner': { role: [], effect: { '()': ['effectBoundary'] }, pure: [] },
  'src/dacs/effect-boundary.mjs#createEffectBoundary': { role: [],
    effect: Object.fromEntries(['checkNow', 'checkPaymentProgress', 'dispatchPass', 'pass', 'refresh', 'signPass', 'signerFor', 'withFence'].map((name) => [name, ['effectBoundary']])),
    pure: ['connectionGeneration', 'recordClientStop', 'recordFinalStop', 'recordObserved', 'recordStoppedBeforePass', 'replaceConnection'] },
  'src/dacs/effect-history.mjs#createEffectHistory': { role: [], effect: {}, pure: ['append', 'read'] },
  'src/dacs/operation-suspension.mjs#createOperationSuspensions': { role: [], effect: {}, pure: ['latest', 'resumeIfLatest', 'suspend'] },
  'src/dacs/effect-history.mjs#createAppendOnlyLanes': { role: [], effect: {}, pure: ['append', 'read', 'readExisting'] },
  // The admit it makes verifies a proof and claims it in the ledger; the ledger only writes its own one-use files.
  'src/dacs/explicit-resume.mjs#createExplicitResume': { role: [], effect: {}, pure: ['admitterFor'] },
  'src/dacs/resume-proof-ledger.mjs#createResumeProofLedger': { role: [], effect: {}, pure: ['claim', 'init'] },
  'src/dacs/seller-durable-state.mjs#createSellerDurableState': { role: [], effect: { anchor: ['anchor'], signOnce: ['signOnce'] },
    pure: ['assertHeld', 'bindSettlement', 'close', 'context', 'firstDiagnostic', 'hasAnchor', 'inspectLocks', 'keptSettlementClaim', 'legacyAcceptedChallenges', 'loadSession', 'pendingSignatureCommitment', 'readAnchor', 'reconcileAnchor', 'reconcileJob', 'recordedTransfer',
      'releaseAbandonedLock', 'releaseSignatureCommitment', 'releaseStaleLocks', 'reserveSignatureCommitment', 'retainContext', 'saveSession', 'sessions', 'settlementBoundTo', 'settlementJob', 'signature',
      'withJob', ...prefixed('fencedStore', ['acquireLease', 'bindHash', 'bindSessionAuthorization', 'claimCheckpoint', 'create', 'list', 'load', 'renewLease', 'transition']),
      ...prefixed('receiptStore', ['claim', 'consumePermit', 'inspectPermit'])] },
  'src/dacs/seller-agent.mjs#createSellerAgent': { role: [], effect: Object.fromEntries(AGENT_EFFECTS.map((name) => [name, ['effectBoundary', 'signOnce', 'anchor']])),
    pure: ['assertListingNotRevoked', 'profileGate.allow', 'profileGate.checkPeer', 'profileGate.enable', 'profileGate.verify', 'readPayment',
      'admitSessionPresentation', 'assertAuthenticatedPayment', 'assertSettlementCredit', 'close', 'confirmBuyerCopy', 'continuationEvidenceOf', 'deliveryStateOf', 'durableSessionOf', 'durableSessions', 'hasRestoredDelivery',
      'finalityCommitmentAddress', 'firstDiagnostic', 'holdsRecordedPayment', 'keepPaymentToCheck', 'latePaymentReports', 'openDeliveryProblem', 'openPaymentProblem', 'paymentInfo', 'paymentWithheldNeverInvoked', 'readCommitment', 'reconcile', 'releaseStaleLocks', 'retainedAgreementDeadline', 'retainsCommitmentWork', 'retainsPaymentClaim', 'retainsPaymentWork',
      'resumeHint', 'retainedPaymentCreate', 'retainsProposalWork', 'retainsUnfinishedWork', 'revalidateCompletedAnswer', 'settlementJob', 'stageOf', 'transportAgreementOf',
      // It answers at once for an ordinary order. For a two-sided order it reads the saved Vet pair again under the job's lock, which
      // can save or delete local block-proof marks; it signs and sends nothing.
      'refuseHeldJob',
      // It only runs the work it is given, inside the payment's delegated admission; that work reaches the agent's guarded entries.
      'withPaymentResume'] },
  // A fixture payment signs its evidence and anchors it through the agent's guarded signer and durable anchor; its reads only read back.
  'src/dacs/fixture-settlement.mjs#createFixtureSettlement': { role: [], effect: { submitPayment: ['effectBoundary', 'signOnce', 'anchor'] }, pure: ['readPayment', 'verifyRetainedPayment'] },
  // A route's recovery may finish retained work through the agent; its end decision and revalidation only read.
  'src/dacs/seller-effect-routes.mjs#createSellerEffectRoutes': { role: [], effect: Object.fromEntries(EFFECT_ROUTE_PATHS.map((path) => [`${path}.recover`, ['effectBoundary', 'signOnce', 'anchor']])),
    pure: EFFECT_ROUTE_PATHS.flatMap((path) => [`${path}.endAfter`, `${path}.revalidate`]) },
  'src/dacs/commit-on-signature.mjs#signatureCommitmentAnchor': { role: [], effect: { anchorAgreement: ['signatureCommitmentAnchor'] }, pure: [] },
  'src/dacs/signature-domain.mjs#createSignatureDomainLatch': { role: [], effect: {}, pure: ['current', 'observe'] },
  'src/dacs/purchase-protocol.mjs#commitmentReader': { role: [], effect: {}, pure: ['resolve', 'verifyAnchorReceipt'] },
  [EVIDENCE_JOURNAL_KEY]: EVIDENCE_JOURNAL,
  'src/dacs/payment-evidence-wallet-journal.mjs#paymentEvidenceWalletJournalOf': EVIDENCE_JOURNAL,
  'src/dacs/payment-evidence-wallet-journal.mjs#createSignedCreateJournal': { role: [], effect: { clearHeldWrite: JOURNAL_WRITE, guardedCreate: ['guardedCreate'] },
    pure: ['close', 'readSignedProjection', 'readWithheldCreateScope', 'requireWithheldCreateScope', 'withheldMarkerOf'] },
  'src/dacs/payment-evidence-replacements.mjs#createReplacements': { role: [],
    effect: { landedAfterAll: JOURNAL_WRITE, prepareSave: ['replacements.prepareSave'], supersede: JOURNAL_WRITE, takeProjected: ['replacements.prepareSave'] },
    pure: ['bytesToReadBack', 'ended', 'finished', 'isEnded', 'live', 'nextAttempt', 'readBack'] },
  // replacementStatus can repair a wait inside the caller's lock. run wraps the marked sender's request.
  'src/dacs/confirmation-wait.mjs#evidenceConfirmation': { role: [],
    effect: { finish: JOURNAL_WRITE, replacementStatus: JOURNAL_WRITE, reserve: JOURNAL_WRITE, run: ['paymentCreate.markedSend', ...JOURNAL_WRITE] },
    pure: ['check'] },
  // guardedCreate records the admission and moves the Deliverable marker under the journal lock.
  'src/dacs/payment-create-admission.mjs#createPaymentAdmissions': { role: [], effect: { keep: ['guardedCreate', ...JOURNAL_WRITE] }, pure: ['read'] },
  'src/dacs/payment-create-markers.mjs#createPaymentCreateMarkers': { role: [],
    effect: { keepPrepared: ['guardedCreate', ...JOURNAL_WRITE], markedSend: ['paymentCreate.markedSend'], sendDecision: ['guardedCreate', ...JOURNAL_WRITE] },
    pure: ['readWithheldCreateScope', 'requireWithheldCreateScope', 'withheldMarkerOf'] },
  'src/dacs/deliverable-wallet-journal.mjs#createDeliverableWalletJournal': DELIVERABLE_JOURNAL,
  'src/dacs/deliverable-wallet-journal.mjs#deliverableJournalFor': DELIVERABLE_JOURNAL,
  'src/dacs/native-payment-evidence-consumer.mjs#createNativePaymentEvidenceConsumer': { role: [], effect: { anchorEvidence: ['anchorEvidence'] }, pure: ['observeDemosTransfer', 'readEvidence'] },
  'src/dacs/demos-sr2-adapter.mjs#createInMemoryDemosSr2Journal': { role: [], effect: {}, pure: ['get', 'put', 'records', 'withWalletLock'] },
  'src/dacs/demos-sr2-adapter.mjs#createDemosSr2Adapter': { role: [], effect: {}, pure: ['read', 'recheck', 'verifyReceipt'] },
  'src/dacs/authority-reader.mjs#createSellerAuthorityReader': { role: [], effect: {}, pure: ['()'] },
  'src/devnet-demo/artifact-anchor.mjs#createDevnetDemoArtifactAnchor': { role: [], effect: { publish: ['publish'], read: ['artifactAnchor.resend'], readRetained: ['artifactAnchor.resend'],
    resumeRetained: ['resumeRetained'] },
    pure: ['hasIntent', 'readNetworkInfo', 'reconcileApprovals', 'retainedSignedCreate', 'unsignedProof', 'verifyReceipt', 'withheldCreates'] },
  'src/devnet-demo/artifact-projection-check.mjs#createAnchorProjectionChecker': { role: [], effect: {},
    pure: ['domainFromRow', 'projectionAuthentic', 'readCurrentDomain', 'readNetworkInfo', 'rememberKeptDomains', 'rememberSavedDomain', 'sameDomain', 'savedDomainOf', 'verifyReceiptProjection'] },
  'src/devnet-demo/locked-window.mjs#takeWindow': { role: [], effect: {}, pure: ['completed', 'interrupted', 'isTimeout', 'remember', 'save'] },
  'src/devnet-demo/retained-create-recovery.mjs#createRetainedCreateRecovery': { role: [], effect: { resendIfEligible: ['artifactAnchor.resend'] }, pure: ['readBack', 'waitsFor'] },
  'src/devnet-demo/buyer-access.mjs#createOperatorBuyerAccess': { role: [], effect: {}, pure: ['allowsWallet', 'assertRelayWallet', 'assertSellerJob', 'assertSellerWallet', 'assertWallet', 'jobAccess', 'sellerNotice'] },
  'src/devnet-demo/deliverable.mjs#createDevnetPurchasedReportProducer': { role: [], effect: {}, pure: ['()'] },
  // The proof reads the ledger line, the lock, the wallet's history and the chain, and answers; it stores nothing.
  'src/devnet-demo/never-signed-line.mjs#createNeverSignedProof': { role: [], effect: {}, pure: ['()'] },
  // The approval only decides: it signs and sends nothing, and the write it approves signs inside the guarded boundary.
  'src/devnet-demo/operator-approval.mjs#composeSellerApproval': { role: [], effect: {}, pure: ['()'] },
  'src/devnet-demo/operator-approval.mjs#createExactOperatorApproval': { role: [], effect: {}, pure: ['()'] },
  'src/devnet-demo/operator-approval.mjs#createSellerContextAdmission': { role: [], effect: {}, pure: ['release', 'reserve'] },
  'src/devnet-demo/party-vet-store.mjs#createInMemoryPartyVetStore': PARTY_VET_STORE,
  'src/devnet-demo/party-vet-store.mjs#openPartyVetStore': PARTY_VET_STORE,
  'src/devnet-demo/seller-enrollment-reader.mjs#openVerifiedEnrollmentReader': { role: [], effect: {}, pure: ['close', 'entriesFor'] },
  'src/cli/seller-enrollment-source.mjs#createSellerEnrollmentSource': { role: [], effect: {}, pure: ['close', 'entriesFor'] },
  // The factory's build opens the guarded wallet-session port; nothing it builds signs or sends by itself.
  'src/cli/seller-composition.mjs#createSellerCapabilityFactory': { role: [], effect: { '()': ['createSellerWalletSession'] }, pure: [] },
  'src/cli/seller-approvers.mjs#createSellerApprovers': { role: [], effect: {}, pure: ['approve', 'bindFinalizedAdmission', 'bindSourceBinding', 'stop', 'talk.bind', 'talk.ready'] },
  'src/devnet-demo/testnet-listing-admission.mjs#createTestnetListingAdmissionLog': { role: [], effect: {}, pure: ['append'] },
  'src/devnet-demo/testnet-listing-admission.mjs#createTestnetListingAdmission': { role: [], effect: {}, pure: ['()'] },
  'src/cli/service-producer.mjs#loadServiceProducer': { role: [], effect: {}, pure: ['()'] },
  'src/devnet-demo/seller-purchase-source.mjs#sellerRecordsPurchaseResolver': { role: [], effect: {}, pure: ['()'] },
  'src/devnet-demo/seller-state-lock.mjs#acquireSellerBackupLock': { role: [], effect: {}, pure: ['held', 'release'] },
  'src/devnet-demo/seller-state-lock.mjs#acquireSellerStateLock': { role: [], effect: {}, pure: ['held', 'release'] },
  'src/devnet-demo/storage-write-recovery.mjs#storageWriteRpcSigner': { role: [], effect: { '()': ['storageWriteRpcSigner'] }, pure: [] },
  'src/devnet-demo/write-exclusion.mjs#createWriteExclusionRule': { role: [], effect: {}, pure: ['()'] },
  'src/util/immutable-readbacks.mjs#createImmutableReadbacks': { role: [], effect: {}, pure: ['delete', 'get', 'put'] },
  'src/host.mjs#startSellerHost': { role: [], effect: {},
    pure: ['close', 'drain', 'idle', 'phase', 'sessions.begin', 'sessions.reports', 'sessions.retireNow', 'sessions.state', 'sessions.sweep'] },
  'src/devnet-demo/agreement-context.mjs#createDevnetDemoAgreementContextProvider': { role: [],
    effect: { resolveBuyer: ['agreementContextProvider.resolveBuyer', 'effectBoundary'], recoverBuyer: ['agreementContextProvider.recoverBuyer'],
      resolveSeller: ['agreementContextProvider.resolveSeller', 'effectBoundary'], resumeWithheldVet: ['agreementContextProvider.resumeWithheldVet'] },
    pure: ['readBackRecords', 'resumableBuyer', 'release', 'sweep', 'bindRetainedScope', 'bindCounterparty', 'withheldVet', 'usage', 'assertBuyerAccess'] },
  'src/devnet-demo/seller-wallet-session.mjs#createSellerWalletSession': { role: [],
    effect: { finalize: ['sellerWalletSession.finalize'], runCreate: ['effectBoundary'], 'artifactAnchor.publish': ['publish'], 'artifactAnchor.read': ['effectBoundary'],
      'artifactAnchor.readRetained': ['effectBoundary'], 'artifactAnchor.resumeRetained': ['resumeRetained', 'effectBoundary'] },
    pure: ['close', 'connectionAuthority', 'authority.authorityRpc', 'authority.claim', 'authority.context', 'authority.connectionGeneration', 'artifactAnchor.retainedSignedCreate',
      'artifactAnchor.agreementExclusion', 'artifactAnchor.hasIntent', 'artifactAnchor.readNetworkInfo', 'artifactAnchor.unsignedProof', 'artifactAnchor.verifyReceipt', 'artifactAnchor.withheldCreates', ...CHAIN_READER_MEMBERS] },
  // Only a two-sided provider has a pair reader. It replays an admitted context behind the resolveSeller check; it signs and sends nothing.
  'src/devnet-demo/agreement-context.mjs#directedPairReader': { role: [], effect: { readPair: ['agreementContextProvider.resolveSeller'] }, pure: ['ready'] },
  'src/dacs/two-sided-host.mjs#sellerPairReader': { role: [], effect: { readPair: ['agreementContextProvider.resolveSeller'] }, pure: ['ready'] },
  // The record proof reads the clock, the node through the transport's read port, and the seller's own journals.
  'src/devnet-demo/seller-wallet-session.mjs#sellerRecordProof': { role: [], effect: {}, pure: ['clock', 'journalFor', 'readTransaction'] },
  'src/devnet-demo/seller-wallet-session.mjs#createReadOnlyEvidenceFetch': { role: [], effect: {}, pure: ['()'] },
  'src/devnet-demo/seller-wallet-session.mjs#createNodeAuthorityReader': { ...CONNECTION_PAIR, pure: [...CONNECTION_PAIR.pure, ...CHAIN_READER_MEMBERS] },
  'src/devnet-demo/node-chain-readers.mjs#createNodeChainReaders': { role: [], effect: {}, pure: CHAIN_READER_MEMBERS },
  // The Agreement anchor only reads; native delivery and the DEM context are registered descriptors and the rail record is data.
  'src/cli/testnet-capabilities.mjs#buildSessionCapabilities': { role: [], effect: {},
    pure: ['agreementAnchor.readAgreement', 'agreementAnchor.readPendingAgreement', 'agreementAnchor.recheckAgreement', ...CHAIN_READER_MEMBERS.filter((member) => member !== 'observePayment')] },
  'src/devnet-demo/node-chain-readers.mjs#createReadOnlyDemosSr2Journal': { role: [], effect: {}, pure: ['get', 'put', 'records', 'withWalletLock'] },
  // The testnet admission's six methods only read; its one write is the admission record on the operator's stdout.
  'src/cli/testnet-admission.mjs#createTestnetAdmission': { role: [], effect: {},
    pure: ['admit', 'readRevocationMarker', 'readRevocationSurfaces', 'readVetAnchorReceipt', 'resolveVetRecord', 'verifyVetAnchorReceipt'] },
  'src/devnet-demo/connection-authority.mjs#createConnectionAuthorityReader': CONNECTION_PAIR,
  // The doctor's read-only owner, connection reader and observer: the owner's fence is a read-ordering lease, its route check reads the
  // node's build and chain, and nothing signs or sends.
  'src/devnet-demo/doctor-node.mjs#openDoctorNode': { role: [], effect: {},
    pure: ['close', 'readAuthority', 'owner.acquireConnectionFence', 'owner.checkRoute', 'owner.close', 'owner.currentLocal', 'owner.fetchImpl', 'owner.getContext', 'observer.observe',
      'observer.provenance', 'observer.readNodeInfo'] },
  'src/devnet-demo/passive-listing-reader.mjs#createPassiveListingReader': { role: [], effect: {}, pure: ['close', 'readPublishedListing'] },
  'src/cli/listing-history-scan.mjs#createListingHistoryScanner': { role: [], effect: {}, pure: ['()'] },
  'src/devnet-demo/listing.mjs#createDevnetDemoListingPublisher': { role: [], effect: { '()': ['createDevnetDemoListingPublisher', 'effectBoundary'] }, pure: [] },
  // The publisher, the presentation signature and both sends of the retained CREATE each run in a pass of the guarded effect boundary;
  // the history read and close only read and close.
  'src/cli/listing-publish-effects.mjs#openListingPublication': { role: [], effect: { publisher: ['createDevnetDemoListingPublisher', 'effectBoundary'],
    signPresentation: ['effectBoundary'], dispatchRetained: ['effectBoundary'], sendAgainIfDue: ['artifactAnchor.resend'] }, pure: ['readCreateHistory', 'keptForSend', 'heldWrite', 'close'] },
  'src/devnet-demo/create-pass.mjs#createSellerCreatePass': { role: [], effect: { runCreate: ['effectBoundary'] }, pure: [] },
  'src/devnet-demo/create-pass.mjs#lateSellerCreatePass': { role: [], effect: { '()': ['effectBoundary'] }, pure: [] },
  'src/seller-key.mjs#openSellerKey': { effect: { sign: ['sellerKey.sign'] }, role: ['readOnlyAnswerSigner', 'integritySigner.sign'], pure: ['close'] },
  'src/dacs/seller-http.mjs#createSellerAgentClient': { role: [], pure: [], effect: Object.fromEntries(['propose', 'agreementState', 'commit', 'commitOnSignature', 'submitPayment', 'bundleRequest',
    'countersign', 'confirmBuyerCopy', 'agreementContext', 'contextChallenge'].map((method) => [method, [`sellerAgentClient.${method}`]])) },
  // For an effect-route success signAnswer signs in a pass of the guarded boundary; a read answer or refusal goes to the closed read-only role.
  'src/dacs/answer-signers.mjs#createAnswerSigners': { role: [], effect: { signAnswer: ['effectBoundary'] }, pure: [] },
  'src/dacs/seller-wire-requests.mjs#wireAuthenticator': { role: [], effect: { sign: ['effectBoundary'], 'store.reserve': ['reserveCoordinated'] },
    pure: ['encode', 'open', 'reopen', 'store.claim', 'store.reconcile', 'store.finish', 'store.assertPending', 'store.assertSession'] },
  'src/dacs/seller-presentation.mjs#createRefusedMessageLimit': { role: [], effect: {}, pure: ['enter', 'refused'] },
  'src/dacs/seller-context-route.mjs#createWireSellerContextRoute': { role: [],
    effect: { handleContext: PROVIDER_CALLS, revalidateContextOutcome: ['agreementContextProvider.recoverBuyer'], readPlannedAgreement: ['agreementContextProvider.recoverBuyer'] },
    pure: ['closeAttempts', 'closeJobAttempt', 'messageLimit.enter', 'messageLimit.refused'] },
  'src/dacs/seller-context-restart.mjs#createContextRestart': { role: [], effect: {}, pure: ['()'] },
  'src/dacs/seller-context-recovery.mjs#resumeContext': { role: [], effect: { '()': PROVIDER_CALLS }, pure: [] },
  'src/dacs/seller-context-continuation.mjs#createContextOutcomeRevalidation': { role: [], effect: { '()': ['agreementContextProvider.recoverBuyer'] }, pure: [] },
  'src/dacs/dem-delivery-context-consumer.mjs#demDeliveryContextHost': { role: [],
    effect: { resolveBuyer: ['agreementContextProvider.resolveBuyer'], recoverBuyer: ['agreementContextProvider.recoverBuyer'] }, pure: ['resumableBuyer', 'bindRetainedScope'] },
});

// The exports named like constructors (create, open, take, compose, late) that return only data or a registered-capability
// descriptor, so they have no row. kit-operation-guard.test.mjs builds each and checks it hands out no function.
export const NO_CAPABILITY = Object.freeze({
  // Only the channel ID and the two opening nonces.
  'src/dacs/negotiation/order.mjs': ['openChannelSeed'],
  // A frozen { source, authority } descriptor; its callbacks are reached through the registry.
  'src/dacs/dem-delivery-context-consumer.mjs': ['createDemDeliveryContext'],
  // A frozen { source, authority } descriptor; its submit is reached through the registry and checks the guard there.
  'src/dacs/native-dem-delivery-consumer.mjs': ['createNativeDemDeliveryCapability'],
  'src/devnet-demo/native-delivery.mjs': ['createDevnetDemoDeliveryCapability'],
  // The opened request envelope, as the wire verified it.
  'src/dacs/seller-wire-requests.mjs': ['openWireRequest'],
  // The lease holder's id.
  'src/dacs/process-lease.mjs': ['takeLease'],
  // Nothing: the lease is this process's own.
  'src/dacs/seller-state-holder.mjs': ['takeLease'],
  // The store's own database handle and its saved configuration.
  'src/dacs/seller-transport-file.mjs': ['openTransportDatabase'],
  // The approval attempt record the hold was decided in, or null.
  'src/devnet-demo/approval-hold.mjs': ['takeApprovalHold'],
  // Whether a late write is still watched.
  'src/devnet-demo/late-write-watch.mjs': ['lateWriteWatchOpen'],
  // Nothing: it makes a private directory.
  'src/private-directory.mjs': ['createPrivateDirectory'],
  // The hashes of an order's open late reports.
  'src/dacs/refused-payment-reports.mjs': ['openLateReports'],
});

// Exports outside the constructor name rule that return a function or an object with function members, read from each
// `export function`'s return in src/. Each has a row.
export const ALSO_CONSTRUCTORS = Object.freeze(['evidenceConfirmation', 'resumeContext', 'demDeliveryContextHost', 'wireAuthenticator', 'commitmentReader', 'currentAuthorizationFor', 'signedHistoryReader',
  'sellerRecordsPurchaseResolver', 'signatureCommitmentAnchor', 'storageWriteRpcSigner', 'startSellerHost', 'contextOperationView', 'completedContextOutcome', 'savedEvaluationFor',
  'sellerStoreInternals', 'admissionTransactionInternals', 'admissionRecordReader', 'loadKeyFile', 'deliverableJournalFor', 'paymentEvidenceWalletJournalOf', 'acquireSellerBackupLock', 'acquireSellerStateLock', 'wireJournalState',
  'buildSessionCapabilities', 'loadServiceProducer', 'currentCreateOperation', 'copyDelegatedKey', 'sellerDelegatedKeyInternals', 'sellerDelegatedKeyProbe',
  'sellerSessionStore', 'sellerCapabilityStore', 'keptPaymentCommands', 'boundedArtifactReads', 'directedPairReader', 'sellerPairReader', 'sellerRecordProof', 'buildFourHooks', 'runTalks']);
