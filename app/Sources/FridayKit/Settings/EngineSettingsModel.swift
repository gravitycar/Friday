import Foundation
import Observation

@MainActor
@Observable
public final class EngineSettingsModel {
    public private(set) var settings: Loadable<EngineSettings> = .loading
    public private(set) var drafts: [EngineSettingField: FieldDraft] = [:]

    @ObservationIgnored private let client: EngineClient
    @ObservationIgnored private var lastGeneration = 0
    @ObservationIgnored private let checkoutChanged: @MainActor () async -> Void

    public init(client: EngineClient, checkoutChanged: @escaping @MainActor () async -> Void) {
        self.client = client
        self.checkoutChanged = checkoutChanged
    }

    public func refresh() async {
        let client = self.client
        let result = await Loadable.capture { try await client.call(Api.settingsGet, EmptyParams()) }
        if case .loading = result, case .loaded = settings { return }
        settings = result
    }

    public func text(for field: EngineSettingField) -> String {
        if let draft = drafts[field] { return draft.text }
        guard case .loaded(let current) = settings else { return "" }
        return FieldText.value(current, field)
    }

    public func edit(_ field: EngineSettingField, text: String) {
        if case .loaded(let current) = settings, FieldText.value(current, field) == text {
            if drafts[field]?.state != .saving { drafts[field] = nil }
            return
        }
        lastGeneration += 1
        let generation = lastGeneration
        var state = DraftState.editing
        do {
            _ = try FieldText.engineChange(field, text: text)
        } catch {
            state = .refused(error.message)
        }
        drafts[field] = FieldDraft(text: text, state: state, generation: generation)
    }

    public func revert(_ field: EngineSettingField) {
        guard drafts[field]?.state != .saving else { return }
        drafts[field] = nil
    }

    public func save(_ field: EngineSettingField) async {
        guard let draft = drafts[field], draft.state != .saving else { return }
        let change: EngineSettingChange
        do {
            change = try FieldText.engineChange(field, text: draft.text)
        } catch {
            drafts[field]?.state = .refused(error.message)
            return
        }
        drafts[field]?.state = .saving
        let client = self.client
        let generation = draft.generation
        do {
            let result = try await client.call(Api.settingsSet, change)
            settings = .loaded(result)
            if drafts[field]?.generation == generation { drafts[field] = nil }
        } catch {
            if drafts[field]?.generation == generation {
                drafts[field]?.state = .refused(SettingsText.message(for: error))
            }
            return
        }
        if field == .checkoutPath { await checkoutChanged() }
    }

    public func clearDrafts() {
        drafts = drafts.filter { $0.value.state == .saving }
    }
}
