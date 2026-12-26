export interface SquadDefinition {
  name: string;
  code: string;
  batters: readonly string[];
  bowlers: readonly string[];
}

export const TEAM_IND: SquadDefinition = {
  name: 'India XI',
  code: 'IND',
  batters: [
    'A. Sen',
    'R. Verma',
    'V. Nair',
    'K. Gill',
    'S. Kulkarni',
    'D. Rawat',
    'H. Rana',
    'P. Chahar',
    'M. Saini',
    'N. Joshi',
    'Y. Thakur',
  ],
  bowlers: ['Y. Thakur', 'M. Saini', 'H. Rana', 'P. Chahar', 'N. Joshi'],
};

export const TEAM_AUS: SquadDefinition = {
  name: 'Australia XI',
  code: 'AUS',
  batters: [
    'L. Mercer',
    'C. Vance',
    'B. Hartley',
    'T. Kellerman',
    'J. Fraser',
    'W. Sutherland',
    'R. Khan',
    'O. Spencer',
    'M. Abbott',
    'K. Richardson',
    'S. Johnson',
  ],
  bowlers: ['R. Khan', 'O. Spencer', 'M. Abbott', 'K. Richardson', 'S. Johnson'],
};
