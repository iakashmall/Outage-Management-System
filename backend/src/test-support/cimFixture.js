// Tiny synthetic CIM file (CIMST- ids, UTM 44N metres near Dehradun) shared by the CIM selftests.
// ---- synthetic file: UTM 44N metres near Dehradun ----
const E0 = 217700, N0 = 3354280;
const pt = (id, i, dx, dy) => `<cim:DiagramObjectPoint rdf:ID="${id}.${i}"><cim:DiagramObjectPoint.sequenceNumber>${i}</cim:DiagramObjectPoint.sequenceNumber><cim:DiagramObjectPoint.xPosition>${E0 + dx}</cim:DiagramObjectPoint.xPosition><cim:DiagramObjectPoint.yPosition>${N0 + dy}</cim:DiagramObjectPoint.yPosition><cim:DiagramObjectPoint.DiagramObject rdf:resource="#${id}.LO" /></cim:DiagramObjectPoint>`;
export const dobj = (asset, sym, pts) => `<cim:TextDiagramObject rdf:ID="${asset}.LO"><cim:DiagramObject.IdentifiedObject rdf:resource="#${asset}" /><cim:TextDiagramObject.symbolID>${sym}</cim:TextDiagramObject.symbolID></cim:TextDiagramObject>${pts.map((p, i) => pt(asset, i, p[0], p[1])).join('')}`;
export function cimXml({ crs = 'CoordinateSystem_EPSG_32644', withFuse = true, extraEquipment = '', renameLine = 'SELFTEST line' } = {}) {
  return `<?xml version="1.0"?><rdf:RDF xmlns:cim="http://iec.ch/TC57/CIM100#" xmlns:pp="http://pp#" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  ${crs ? `<cim:Diagram rdf:ID="${crs}"><cim:IdentifiedObject.mRID>${crs}</cim:IdentifiedObject.mRID><cim:IdentifiedObject.name>WGS_1984_UTM_Zone_44N</cim:IdentifiedObject.name></cim:Diagram>` : ''}
  <cim:Substation rdf:ID="CIMST-SUB"><cim:IdentifiedObject.name>SELFTEST S/s</cim:IdentifiedObject.name></cim:Substation>
  <cim:Substation rdf:ID="CIMST-SUB2"><cim:IdentifiedObject.name>SELFTEST no coordinates</cim:IdentifiedObject.name></cim:Substation>
  <cim:Feeder rdf:ID="CIMST-F1"><cim:IdentifiedObject.name>SELFTEST feeder</cim:IdentifiedObject.name><cim:EquipmentContainer.BelongsToEquipmentContainer rdf:resource="#CIMST-SUB" /></cim:Feeder>
  <cim:ACLineSegment rdf:ID="CIMST-LINE"><cim:IdentifiedObject.name>${renameLine}</cim:IdentifiedObject.name><cim:Equipment.Feeder rdf:resource="#CIMST-F1" /><cim:Equipment.EquipmentContainer rdf:resource="#CIMST-F1" /><pp:ConductingEquipment.ratedVoltage>11000</pp:ConductingEquipment.ratedVoltage><cim:PowerSystemResource.underground>true</cim:PowerSystemResource.underground><cim:Conductor.length>42.5</cim:Conductor.length><cim:ACLineSegment.PerLengthImpedance rdf:resource="#CIMST-PLSI" /></cim:ACLineSegment>
  <cim:PerLengthSequenceImpedance rdf:ID="CIMST-PLSI"><cim:PerLengthSequenceImpedance.r>0.548</cim:PerLengthSequenceImpedance.r><cim:PerLengthSequenceImpedance.x>0.352</cim:PerLengthSequenceImpedance.x></cim:PerLengthSequenceImpedance>
  <cim:PowerTransformer rdf:ID="CIMST-DT"><cim:Equipment.Feeder rdf:resource="#CIMST-F1" /><pp:ConductingEquipment.ratedVoltage>11000</pp:ConductingEquipment.ratedVoltage></cim:PowerTransformer>
  <cim:PowerTransformerEnd rdf:ID="CIMST-DT.END1"><cim:PowerTransformerEnd.PowerTransformer rdf:resource="#CIMST-DT" /><cim:PowerTransformerEnd.ratedU>11000</cim:PowerTransformerEnd.ratedU><cim:PowerTransformerEnd.ratedS>25000</cim:PowerTransformerEnd.ratedS><cim:TransformerEnd.endNumber>1</cim:TransformerEnd.endNumber></cim:PowerTransformerEnd>
  <cim:PowerTransformerEnd rdf:ID="CIMST-DT.END2"><cim:PowerTransformerEnd.PowerTransformer rdf:resource="#CIMST-DT" /><cim:PowerTransformerEnd.ratedU>415</cim:PowerTransformerEnd.ratedU><cim:TransformerEnd.endNumber>2</cim:TransformerEnd.endNumber></cim:PowerTransformerEnd>
  <cim:TransformerMeshImpedance rdf:ID="CIMST-DT.TMI"><cim:TransformerMeshImpedance.FromTransformerEnd rdf:resource="#CIMST-DT.END1" /><cim:TransformerMeshImpedance.leakageImpedancePercent>4</cim:TransformerMeshImpedance.leakageImpedancePercent></cim:TransformerMeshImpedance>
  <cim:PowerTransformer rdf:ID="CIMST-PT"><cim:Equipment.Feeder rdf:resource="#CIMST-F1" /></cim:PowerTransformer>
  <cim:PowerTransformerEnd rdf:ID="CIMST-PT.END1"><cim:PowerTransformerEnd.PowerTransformer rdf:resource="#CIMST-PT" /><cim:PowerTransformerEnd.ratedU>33000</cim:PowerTransformerEnd.ratedU><cim:PowerTransformerEnd.ratedS>12500000</cim:PowerTransformerEnd.ratedS><cim:TransformerEnd.endNumber>1</cim:TransformerEnd.endNumber></cim:PowerTransformerEnd>
  ${withFuse ? '<cim:Fuse rdf:ID="CIMST-FUSE"><cim:Equipment.Feeder rdf:resource="#CIMST-F1" /><pp:ConductingEquipment.ratedVoltage>11000</pp:ConductingEquipment.ratedVoltage><cim:Switch.normalOpen>false</cim:Switch.normalOpen></cim:Fuse>' : ''}
  <cim:EnergySource rdf:ID="CIMST-ES"><cim:Equipment.EquipmentContainer rdf:resource="#CIMST-SUB" /><cim:EnergySource.nominalVoltage>132000</cim:EnergySource.nominalVoltage></cim:EnergySource>
  <cim:ConnectivityNode rdf:ID="CIMST-CN1"><cim:ConnectivityNode.ConnectivityNodeContainer rdf:resource="#CIMST-F1" /></cim:ConnectivityNode>
  <cim:Terminal rdf:ID="CIMST-LINE.T1"><cim:ACDCTerminal.sequenceNumber>1</cim:ACDCTerminal.sequenceNumber><cim:Terminal.ConductingEquipment rdf:resource="#CIMST-LINE" /><cim:Terminal.ConnectivityNode rdf:resource="#CIMST-CN1" /></cim:Terminal>
  <cim:UsagePoint rdf:ID="CIMST-UP"><cim:UsagePoint.ServiceLocation rdf:resource="#CIMST-UP.SL" /></cim:UsagePoint>
  <cim:ServiceLocation rdf:ID="CIMST-UP.SL"><cim:ServiceLocation.EquipmentContainer rdf:resource="#CIMST-F1" /></cim:ServiceLocation>
  ${extraEquipment}
  ${dobj('CIMST-SUB', 'Substation', [[0, 0]])}${dobj('CIMST-LINE', 'ACLineSegment', [[0, 0], [30, 5], [60, 10]])}${dobj('CIMST-DT', 'PowerTransformer', [[20, 3]])}
  ${dobj('CIMST-PT', 'PowerTransformer', [[1, 1]])}${withFuse ? dobj('CIMST-FUSE', 'Fuse', [[25, 4]]) : ''}${dobj('CIMST-CN1', 'ConnectivityNode', [[0, 0]])}${dobj('CIMST-UP', 'UsagePoint', [[40, 8]])}
</rdf:RDF>`;
}
