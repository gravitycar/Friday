import AppKit
import FridayKit
import SwiftUI

struct EngineSettingsTab: View {
    let model: EngineSettingsModel
    let retry: () -> Void

    var body: some View {
        switch model.settings {
        case .loaded(let settings):
            Form {
                Section {
                    TextFieldRow(
                        label: SettingsText.runLimitMac,
                        text: model.text(for: .runLimitMac),
                        draft: model.drafts[.runLimitMac],
                        onEdit: { model.edit(.runLimitMac, text: $0) },
                        onSave: { Task { await model.save(.runLimitMac) } },
                        onRevert: { model.revert(.runLimitMac) })
                    Text(SettingsText.bartlebyOneAtATime)
                }
                Section {
                    TextFieldRow(
                        label: SettingsText.checkoutPath,
                        text: model.text(for: .checkoutPath),
                        draft: model.drafts[.checkoutPath],
                        onEdit: { model.edit(.checkoutPath, text: $0) },
                        onSave: { Task { await model.save(.checkoutPath) } },
                        onRevert: { model.revert(.checkoutPath) })
                    Button(SettingsText.choose, action: chooseCheckout)
                }
                Section(SettingsText.repos) {
                    ForEach(Array(settings.repos.enumerated()), id: \.offset) { _, repo in
                        Text(repoLine(repo))
                    }
                }
            }
            .formStyle(.grouped)
        default:
            SettingsStateView(state: model.settings, retry: retry)
        }
    }

    private func repoLine(_ repo: RepoView) -> String {
        let base = "\(repo.project) · \(repo.defaultBranch)"
        return repo.testOnly ? "\(base) · \(SettingsText.testOnly)" : base
    }

    private func chooseCheckout() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let url = panel.url else { return }
        model.edit(.checkoutPath, text: url.path)
        Task { await model.save(.checkoutPath) }
    }
}
