//
//  PlantScannerApp.swift
//  PlantScannerPoC
//
//  Xcode テンプレートが生成する <ProjectName>App.swift をこの内容で置き換える
//  （ContentView.swift は削除して OK）。
//

import SwiftUI

@main
struct PlantScannerApp: App {
    var body: some Scene {
        WindowGroup {
            ScannerView()
                .preferredColorScheme(.dark)
        }
    }
}
