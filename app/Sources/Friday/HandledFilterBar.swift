import FridayKit
import SwiftUI

struct HandledFilterBar: View {
    let model: MainWindowModel

    private var feed: HandledFeed { model.handled }

    @State private var searchText = ""
    @State private var isCustom = false
    @State private var firstDay = Date()
    @State private var lastDay = Date()

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Picker("", selection: customBinding) {
                Text(MainWindowText.recentRange).tag(false)
                Text(MainWindowText.customRange).tag(true)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            if isCustom {
                HStack {
                    DatePicker(
                        MainWindowText.fromLabel, selection: firstBinding, in: ...lastDay, displayedComponents: .date)
                    DatePicker(
                        MainWindowText.toLabel, selection: lastBinding, in: firstDay..., displayedComponents: .date)
                }
            }
            TextField(MainWindowText.searchPrompt, text: $searchText)
                .textFieldStyle(.roundedBorder)
                .onChange(of: searchText) { _, value in
                    let capped = HandledFilter.capped(value)
                    if capped != value { searchText = capped }
                }
        }
        .padding(8)
        .task(id: searchText) {
            if searchText != feed.filter.search {
                do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
            }
            await apply()
        }
    }

    private var customBinding: Binding<Bool> {
        Binding(
            get: { isCustom },
            set: { value in
                isCustom = value
                if value, case .loaded(let list) = feed.state {
                    firstDay = list.from.date
                    lastDay = list.to.date
                } else if value {
                    firstDay = Date()
                    lastDay = Date()
                }
                Task { await apply() }
            })
    }

    private var firstBinding: Binding<Date> {
        Binding(
            get: { firstDay },
            set: {
                firstDay = $0
                Task { await apply() }
            })
    }

    private var lastBinding: Binding<Date> {
        Binding(
            get: { lastDay },
            set: {
                lastDay = $0
                Task { await apply() }
            })
    }

    private func apply() async {
        let range: HandledRange = isCustom ? .custom(firstDay: firstDay, lastDay: lastDay) : .recent
        await model.setHandledFilter(HandledFilter(range: range, search: searchText))
    }
}
