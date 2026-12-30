// Prints "x y width height" of the first open menu of a process, or "none" after some seconds.
import CoreGraphics
import Foundation
let pid = Int(CommandLine.arguments[1])!
let end = Date().addingTimeInterval(Double(CommandLine.arguments[2])!)
while Date() < end {
  let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as! [[String: Any]]
  for w in windows where (w[kCGWindowOwnerPID as String] as! Int) == pid && (w[kCGWindowLayer as String] as! Int) > 0 {
    let b = w[kCGWindowBounds as String] as! [String: Any]
    print("\(b["X"]!) \(b["Y"]!) \(b["Width"]!) \(b["Height"]!)")
    exit(0)
  }
  usleep(30000)
}
print("none")
