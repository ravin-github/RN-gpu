import ExpoModulesCore
import Vision
import CoreImage
import CoreImage.CIFilterBuiltins
import UIKit

public class SubjectLiftModule: Module {
  // Reuse a single CIContext — creating one per call is expensive.
  private let ciContext = CIContext()

  public func definition() -> ModuleDefinition {
    Name("SubjectLift")

    Constants([
      // JS can branch on this to decide whether to even attempt a lift.
      "isAvailable": Self.isAvailable
    ])

    Function("isAvailable") { () -> Bool in
      return Self.isAvailable
    }

    // liftSubject(inputPath) -> file:// path of a transparent-background PNG, or nil.
    // Returning nil (rather than throwing) lets JS gracefully fall back to the raw photo.
    AsyncFunction("liftSubject") { (inputPath: String) -> String? in
      guard #available(iOS 17.0, *) else { return nil }

      let cleanPath = inputPath.replacingOccurrences(of: "file://", with: "")
      guard let uiImage = UIImage(contentsOfFile: cleanPath),
            let cgImage = uiImage.cgImage else {
        return nil
      }

      let ciImage = CIImage(cgImage: cgImage)
      let request = VNGenerateForegroundInstanceMaskRequest()
      let handler = VNImageRequestHandler(ciImage: ciImage)

      do {
        try handler.perform([request])
      } catch {
        return nil
      }

      guard let result = request.results?.first,
            !result.allInstances.isEmpty else {
        // No foreground subject detected — let JS fall back.
        return nil
      }

      do {
        // Alpha mask for every detected instance, composited over transparency.
        let maskBuffer = try result.generateScaledMaskForImage(
          forInstances: result.allInstances,
          from: handler
        )
        let mask = CIImage(cvPixelBuffer: maskBuffer)

        let filter = CIFilter.blendWithMask()
        filter.inputImage = ciImage
        filter.maskImage = mask
        filter.backgroundImage = CIImage.empty()

        guard let output = filter.outputImage else { return nil }

        // Crop tight to the subject so the card shows a centered cutout.
        let cropped = output.cropped(to: output.extent)

        guard let outCG = self.ciContext.createCGImage(cropped, from: cropped.extent),
              let pngData = UIImage(cgImage: outCG).pngData() else {
          return nil
        }

        let outURL = FileManager.default.temporaryDirectory
          .appendingPathComponent("cutout-\(UUID().uuidString).png")
        try pngData.write(to: outURL)
        return outURL.absoluteString
      } catch {
        return nil
      }
    }
  }

  private static var isAvailable: Bool {
    if #available(iOS 17.0, *) { return true }
    return false
  }
}
